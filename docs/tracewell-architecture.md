# Tracewell: Software Architecture Document

|                        |                                                                  |
| ---------------------- | ---------------------------------------------------------------- |
| **Product**            | Tracewell Data Workbench                                         |
| **Document**           | Software Architecture Document (SAD)                             |
| **Version**            | 0.1 (covers the long-term architecture and the R0 slice 1 build) |
| **Date**               | 19 October 2026                                                  |
| **Author and owner**   | Prasad (Prasad-DataAnalyst)                                      |
| **Companion document** | `docs/tracewell-product-spec.md` (PRD v0.1)                      |
| **Status**             | Approved for slice 1 implementation                              |

---

## 1. Purpose and scope

This document settles the open decision "engine implementation language" (PRD §19) and describes:

- the long-term architecture: desktop application, browser Lite edition, engine abstraction, and the path to 10 GB+;
- the exact architecture of **R0 slice 1**. This is the first vertical slice that can be fully built, unit-tested and end-to-end tested in a headless Linux container. It covers Import → Check → Review → Process → Extract → Export plus project save and open, on real files.

Requirement IDs (FR-_, NFR-_, UI-*) refer to the PRD.

---

## 2. Goals and constraints

### 2.1 Architectural goals

1. **Traceability first.** Every value shown or exported is a pure function of: original files + import specification + the append-only audit log. Any cell can be explained back to its source byte location (FR-AUD-01, G2).
2. **Never block, never hide.** Detectors apply defaults and record each assumption as visible data, with a confidence level and an "assumed" flag (FR-IMP-07/08).
3. **Pick the destination, not the format.** Export profiles are named by destination and encode all of that destination's rules (FR-EXP-01/02).
4. **Validate every output.** An export is reported as successful only after its file and its package have been read back through an independent reader path (FR-EXP-06/07).
5. **Big data is normal.** Text formats are streamed. Engine work goes through a protocol built on handles, windows and jobs, so a native out-of-core engine can replace the in-browser engine without changing the UI (G4, NFR-03/04).
6. **Determinism.** Same inputs + same steps + same rule-packs = same output (NFR-06). The engine never reads the wall clock or a random source directly; both are injected.
7. **Solo maintainability.** One owner from a data-analyst background must be able to read and verify the code. The design therefore prefers one language for slice 1, plain data structures, declarative rules and units held as data files, and few dependencies.

### 2.2 Constraints

| Constraint                                                                                                                                                            | Consequence                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Offline by default, no telemetry, no data leaves the machine                                                                                                          | No network code in the application. A strict Content Security Policy in the production build. An E2E guard fails any test that makes a request off the local origin.     |
| Online only for optional basemaps (later)                                                                                                                             | The future map module is the only component allowed a network permission, behind an explicit setting.                                                                    |
| Enterprise desktop-style UI, not chat-style                                                                                                                           | Menu bar, process toolbar, project tree, tabbed centre, properties panel, Issues/Log/Jobs panel, status bar.                                                             |
| Build container: Linux, 4 CPU, 15 GB RAM, no display, Node 22.22, npm 10.9, Rust 1.97, Python 3.13, Chromium 1194 for Playwright at `/opt/pw-browsers` (a container with a newer build is used through its stable `chromium_headless_shell` link; the suite never downloads browsers), no webkit2gtk | Slice 1 is a web build tested headless. The Tauri desktop shell cannot be built here and comes later. A native engine _can_ be built and tested here headless (slice 2). |
| Permissive licences only (MIT, BSD, Apache-2.0, ISC; MPL-2.0 for unmodified use)                                                                                      | A licence gate script runs in the test pipeline (§14).                                                                                                                   |
| Authorship                                                                                                                                                            | Code, documents, About screen and commits are in the owner's name only. A repository hygiene check runs in the test pipeline.                                            |

---

## 3. Decision summary (architecture decision record)

**Decision.** Build the engine first in **TypeScript, behind a versioned, message-based engine protocol**, running in a Web Worker in the browser and in-process in Node for tests. For files beyond browser memory, add a **native engine (Rust + DuckDB + Parquet) behind the same protocol** from slice 2. The **Tauri desktop shell** loads the same UI build and talks to the native engine.

**Why.**

- Everything in slice 1 can be built and verified in this container with npm alone.
- The browser Lite edition needs an in-browser engine anyway, so the TypeScript engine is permanent product code, not a prototype. In the desktop product it becomes the **reference implementation**: the native engine must reproduce the same issues and digests on the same fixtures (one conformance suite, two independent implementations). That is direct evidence for PRD §16.
- The owner works in one language for slice 1.

**Alternatives considered.**

| Alternative                                                        | Why not chosen for slice 1                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| DuckDB-WASM in the browser plus native DuckDB in Node              | Strongest SQL path, but needs two engine builds kept in step, about 9 MB of engine assets, and extensions that must be vendored to stay offline. The browser build is single-threaded with no spill, and the latest npm tag is a development build. The good ideas are kept for the native engine: SQL-translatable check primitives, raw-text staging, the 10 GB benchmark generated by DuckDB. |
| A Rust core compiled to WebAssembly and linked natively into Tauri | One engine for both editions. But it needs two toolchains plus a WASM toolchain installed from the network, and puts a Rust learning curve on the solo owner at the start. Its key ideas are kept: injected clock and IDs, state rebuilt by replaying the audit log, fixed timestamps in written files.                                                                                          |

**Accepted costs.**

- The TypeScript engine is memory-bound: roughly 1–2 M rows × 30 columns per dataset in a browser tab. It enforces a memory budget and falls back to a partial import with a visible issue.
- Check primitives and steps will exist in TypeScript and in SQL. This is contained by a small, closed set of primitives, each with a defined SQL template, and by the shared conformance suite.

### 3.1 Decision D-12 (slice 2): import planning is written once

**Context.** Detection (encoding, delimiter, header rows, types, units, roles, null markers, date formats, CRS) is about 1,900 lines of TypeScript heuristics tuned to the messy-file library. Re-implementing it in Rust would double the code most likely to diverge between engines, and the plan it produces is already engine-neutral data: the `ImportSpec` that the `source.add` audit entry records.

**Decision.** Planning stays in TypeScript, the reference implementation. The native engine **executes** a reviewed plan rather than re-deriving one.

- Protocol 0.2 adds an optional `preview` field to `importFile`: the `ImportPreview` the user reviewed. The TypeScript engine plans again (same input, same result); the native engine imports exactly that plan. (Protocol 0.3 adds `getHealth`, section 7.7; protocol 0.4 adds mapping templates, section 7.3; protocol 0.7 adds `listCrs`, section 3.4; protocol 0.8 adds `getPlaces`, section 7.6; protocol 0.9 adds `getDensity` and a box for `getPlaces`, section 7.6; protocol 0.10 adds the `set_conventions` decision and `ProjectSummary.conventions`, section 7.5a; protocol 0.11 adds `installRulePack` and `ProjectSummary.installedPacks`, section 3.6; protocol 0.12 adds `setProfile`, `ProjectSummary.user`, `DatasetSummary.signOffs`, `Issue.assignee` and the `assign_issue` and `sign_off` decisions, section 3.7; protocol 0.13 adds `compareDatasets`, section 3.8; protocol 0.14 adds the `resample` step kind, section 3.9; protocol 0.15 adds the `calculate` step kind, section 3.10; protocol 0.16 adds the `join` step kind and `StepPreview.unmatched`, section 3.11; protocol 0.17 adds the `set_contract` and `assign_contract` decisions, `ProjectSummary.contracts`, `DatasetSummary.contract` and a rule-pack's `conventions`, section 3.12; protocol 0.18 adds `messageText` and `fixText` to `EngineErrorData`, the templates of an error's message and fix, section 3.18; protocol 0.19 adds the `place_dataset` decision and `DatasetSummary.place`, section 3.19; protocol 0.20 adds `getSeries`, section 3.20; protocol 0.21 adds the templates of a job's phase, a row's or cell's locator, the reason a map places nothing and an export profile's refusal (`phaseText`, `locatorText`, `reasonText`, `fixText`), section 3.18; protocol 0.22 adds the templates of an issue's title, message, explanation and source (`titleText`, `messageText`, `explanationText`, `sourceText`), section 3.18; protocol 0.23 adds the templates of a step's description and of a recipe plan's steps and problems (`descriptionText`, `stepsText`, `problemsText`, `problemText`), section 3.18; protocol 0.24 adds `pauseJob` and `resumeJob`, the `paused` job outcome, the `job.paused` and `job.resumed` events and the `JOB_PAUSED` error, section 3.22; protocol 0.25 adds the `set_technology` decision and `ProjectSummary.methane`, section 3.23; protocol 0.26 adds the `set_methane_role` decision, `DatasetSummary.methaneRole` and `getMethaneHierarchy`, section 3.24; protocol 0.27 adds a role's `rate`, `uncertainty`, `time` and `hours` columns and the `operations` kind, section 3.24; protocol 0.28 adds the `set_reconciliation` decision and `ProjectSummary.methane.reconciliation`, section 3.25; protocol 0.29 adds `reconcile`, a job whose result is a `Reconciliation`, section 3.25; protocol 0.30 adds `getReconciliationSite`, section 3.25; protocol 0.31 adds the `set_investigation` decision, `ProjectSummary.methane.investigations`, and each site's and the totals' results after the investigations' adjustments, section 3.26; protocol 0.32 adds a role's `wind` column, the `set_attribution` decision and `ProjectSummary.methane.attribution`, section 3.27; protocol 0.33 adds `attribute`, a job whose result is an `Attribution`, section 3.27; protocol 0.34 has a reconciliation count the measurements attributed to a site, with `Reconciliation.attribution`, the `ambiguous`, `unattributed` and `not-placed` reasons, the `attributed` note and the rows attributed among a site's rows, section 3.27; protocol 0.35 adds `Reconciliation.coverage`, the coverage rules of the built-in OGMP pack and of the installed packs checked over a reconciliation's sites, with the four coverage check primitives a pack may use, section 3.28; protocol 0.36 adds `exportMethane`, a job that delivers an output of the methane reconciliation as a validated package, the reconciliation report first, and an export record that names no dataset, section 3.29; protocol 0.37 adds the `ogmp-workbook` output, the OGMP 2.0 workbook, and the RB-XLSX-VALUES check, section 3.29; protocol 0.38 adds the `verifier-package` output, the verifier evidence package with every row the reconciliation read and the source files, the file roles `reconciliation`, `technologies`, `rows` and `original`, and the RB-JSON-CONTENT check, section 3.29; protocol 0.39 adds the `bi` export profile for Power BI and Tableau and the RB-BI-FIELDS and RB-BI-SCRIPT checks, section 3.30; protocol 0.40 adds `listMethods`, the register of calculation methods with their sources, ranges and reference cases, section 3.31; protocol 0.41 adds the `local_time` step kind, `StepPreview.localTime`, `StepResult.localTime` and `listTimeZones`, section 3.32; protocol 0.42 adds a resample's `zone` and `dayStart`, section 3.33; protocol 0.43 adds the time-weighted methods `time_mean`, `time_total` and `time_covered` and a resample's `interpolation`, section 3.34; protocol 0.44 adds the date format `d-mon-y`, section 3.35; protocol 0.45 adds the `update_rule_packs` decision, `ProjectSummary.builtinPacks` and `ProjectSummary.newerBuiltinPacks`, and the `clock_change` check primitive, section 3.36; protocol 0.46 adds a workbook's sheets read as one and totals rows left out (`XlsxOptions.sheets` and `totals`, `SniffResult.alikeSheets`, `SheetInfo.defaultTable`, `TableSchema.source.firstCol` and `stack`, and the overridable properties `sheets` and `totals`), section 3.37; protocol 0.47 adds Unix times and the qualities a source gives its readings (the date formats `unix-s` and `unix-ms`, the column role `quality` and the `source_quality` check primitive), section 3.38; protocol 0.48 adds run signals (a methane role's `signal`, `getColumnStates`, a reconciled site's `unknownHours`, the `signals` among a site's rows, the reasons `no-equipment` and `same-time`, and `runSignal` in a methane output's manifest) and lets a methane role name columns that steps make, section 3.39; protocol 0.49 lets a comparison pair key columns whatever each side names them, and adds the values it compares within a tolerance (`CompareRequest.values`, `Comparison.values` and `Comparison.groups`), section 3.40; protocol 0.50 adds `productionReport`, a job whose result is a `ProductionReport`, the `production-report` export profile with `ExportRequest.report` and the manifest's `report`, the RB-REPORT-TOTALS check, and the figures of a report among what a case of the register expects, section 3.41; protocol 0.51 adds the `gas_properties` step kind, `StepPreview.gas`, `StepResult.gas` and `listGasComponents`, the standard conditions `std-20C-101.325kPa`, and the columns as they were read (`spec`) to the entry of a changed reading setting and of its revert, section 3.42; protocol 0.52 adds the `lng_energy` step kind, `StepPreview.lng`, `StepResult.lng`, what the data of the LNG density are (`lng`) to `listGasComponents`, and a gas step's `rounding`, section 3.43; protocol 0.53 adds the split of a difference by the factors of its value (`CompareRequest.split`, `Comparison.split`, and the `split` of a group and of a difference), and refuses to compare energies or calorific values at two combustion reference temperatures, section 3.44; protocol 0.54 adds the `boil_off` step kind, `StepPreview.boilOff` and `StepResult.boilOff`, and the quantity `fraction_rate`, section 3.45; protocol 0.55 adds the `cargo_emissions` step kind, `StepPreview.emissions` and `StepResult.emissions`, `listEmissionFactors`, the job `emissionStatements`, the export profile `emissions-statement` with the `statement` of an export request and of its manifest, and the quantities `mass_co2e`, `mass_per_energy` and `co2e_per_energy`, section 3.46.)
- A file given by path is previewed through a source that reads only the ranges asked for (`FileSystem.open`), so planning never loads a large file.
- Sniffing reads at most 1 MiB, so planning in TypeScript costs the same for a 10 GB file as for a small one. In the desktop edition the planner answers `sniff` and the native engine answers everything that touches the full file.
- What _is_ ported to Rust is what executes a plan: the CSV reader (line skipping, the RFC 4180 tokenizer with its tolerances, header assembly and ragged-row shaping, so rows, physical-line locators and import notes come out the same) and the cell parser (numbers with locale separators, null markers, the date families, booleans). Both are checked against the TypeScript code by the conformance suite over the whole messy-file library.
- The check primitives run in the native engine as SQL over the working view (SAD section 8.3). The two windowed series checks, flatline runs and the Hampel spike test, stream the ordered series from DuckDB through Rust, because a sliding median over millions of short frames is slow in SQL. Rule packs, the unit registry and the quantity table (`src/units/quantities-2026.1.json`) are the same JSON files in both engines, so a pack's SHA-256 names the same rules whichever engine ran them.

**Consequences.** Both engines write identical `source.add` payloads for the same file and plan, so their audit logs mean the same thing. Parity work moves to execution: reading every format under a plan, check primitives as SQL, steps as SQL views, and exports.

**Revised for engine parity (delimited text).** Connecting the user interface to the native engine (section 17) needs that engine to answer `sniff` itself, or the desktop edition would carry two engines. Detection for CSV and TSV is therefore ported to Rust (`detect.rs` and `sniff.rs` in the crate), with the TypeScript code as the reference. Every evidence text, confidence and tie-break is the same, and lengths are counted in UTF-16 code units and white space matched as JavaScript does.

- **Parity checks.** The conformance suite compares the two previews over:
  - the messy-file library;
  - generated files longer than the 1 MiB sample, with ragged rows, a quoted field open at the cut, and a character cut in two;
  - title blocks, units rows, single quotes and windows-1252 bytes;
  - settings chosen by the user, including invalid ones, which both refuse with the same message;
  - mapping templates that rename, retype, re-unit and re-role columns.

  A one-off differential run over 302 generated variants of the library, each with 13 sets of settings, found no differences.
- **Imports plan themselves.** The native engine now plans an import again from the file, as the TypeScript engine does, so a preview sent with `importFile` is no longer needed. A mapping template is applied by the engine's own choice, never trusted from a preview.
- **Overrides.** The native engine records changed import settings, column overrides and a template's changes as `detection.override` decisions, after the import and in the same order as the TypeScript engine. It takes later override decisions and their reverts the same way (section 7.3). It refuses two overrides the TypeScript engine accepts without being able to show the result consistently: a type change that alters how a column with cell edits is stored, and an override that would break a step built on the column.
- **Parquet (native).** The native engine reads Parquet through DuckDB and makes each value the raw field the TypeScript reader makes of it: native numbers, booleans, dates and timestamps keep their types, so native detection and parsing take typed fields as the TypeScript ones do, not only text. The footer gives the columns and the row count; the file's own row number is each row's locator (`row 12, column "rate"`). Two known differences remain. A nanosecond timestamp adjusted to UTC keeps only microseconds, because DuckDB holds such instants to the microsecond. Lists, maps and structs become JSON text written from DuckDB's JSON of them, so a map may be written differently from the TypeScript reader's object.
- **JSON (native).** The native engine reads JSON and JSON Lines with its own streaming reader rather than DuckDB's, which infers types and orders keys by its own rules. It decides the layout from the head of the file as the TypeScript reader does and makes each value the same raw field: numbers, booleans and nulls keep their types, and nested objects and arrays become JSON text written as `JSON.stringify` writes them. Keys come in the order JavaScript gives an object's keys: keys that are array indices (such as `"2"`) first in ascending order, then the rest as first seen; a repeated key keeps its first place and its last value. Records stream one at a time, so memory is bounded by the largest record, and each row's locator is its record or, for JSON Lines, its line (`record 12, key "rate"`). One known difference remains: why a parser stopped on broken JSON is worded by the parser, and the TypeScript engine's wording differs between browsers. Both engines refuse such a file with the same code, line or record count and fix; only that reason is their own.
- **Excel (native).** The native engine reads .xlsx and legacy .xls workbooks with a port of the TypeScript reader (`xlsx.rs`) rather than a library such as `calamine`, because layout detection (blocks, titles, multi-row headers, units rows), the cell conversions (number formats, serial dates in both date systems, ISO date cells, errors, cached formula results) and every refusal must match it. It reads a workbook in memory, as the TypeScript reader does, with the same caps on an .xlsx package (10,000 entries and 512 MiB expanded) and the same bounds on a compound file's sectors and chains; its XML tokenizer expands only the predefined entities and character references and refuses a document type declaration. A chosen sheet or table is recorded as an override and read again as in the TypeScript engine. Sheets read as one and totals rows (decision D-48) are found by `xlsx/stack.rs`, a port of `stack.ts`. One known difference remains: why an XML parser stopped on a part that is not well-formed is worded by the parser, so both engines refuse such a workbook with the same code, part and fix, but their own reason.
- **GeoJSON (native).** The native engine reads GeoJSON with a port of the TypeScript reader (`geojson.rs`): a FeatureCollection streamed a feature at a time, a single Feature or a bare Geometry, with the property keys, the nested properties, the geometry types and the CRS (a legacy `crs` member, else the RFC 7946 default) detected from the head of the file as the TypeScript reader does. Property values are the same raw fields as a JSON record's. A feature's geometry, valid or not, is held as the JSON text `JSON.stringify` writes for it, with its members in the order the file has them; a number past what a double holds is null in it, and -0 is 0, in both engines, so what is shown, exported, saved and hashed is the value itself. The geometry tests (validity, ranges, the swap heuristic, boxes) are a port of `src/geo` (`geo.rs`) and run inside DuckDB as scalar functions (`geofn.rs`), so the spatial checks, the area filter and a geometry column's statistics are SQL beside every other condition. One known difference remains, as for JSON: why a parser stopped on broken JSON is worded by the parser.
- **Rechecks (native).** A decision on a checked dataset re-runs the checks before it returns, as in the TypeScript engine, but the native engine re-runs only the checks the decision can change, from what each kind of check reads: a cell edit changes its column and every column computed from it (converted, or transformed with the other coordinate), so a check of single columns runs again on those, a check of the whole table (duplicate rows) runs again, a series check runs again in full when the edit changes a series' time or ID, and checks that read only the schema or the import's notes do not run. A change of the project area re-runs the two checks that read it. Every other result of the last run stands. That is exact because each change to a checked dataset ends with a run of one kind or the other, so the issues present are always what a full run gives; a check kind whose inputs the engine does not know runs in full. Other decisions (exclusions, steps, overrides) run every check. On 5 million rows a pressure edit takes 3.1 s instead of 8.3 s and a project area 0.06 s instead of 8.1 s (see the benchmarks).
- **Scope.** Every format and every export profile of the TypeScript engine is native.
- **Cost.** This revision accepts the divergence risk this decision first avoided; the parity checks above are how it is held.

### 3.2 Decision D-13 (slice 2): one project file, with optional caches

**Context.** A project is rebuilt by replaying its audit log over its original files (section 11). For a 10 GB file that means importing it again on every open, minutes of work. Section 4.3 left open whether large projects should be a stored ZIP64 `.twp` or a project folder exported to `.twp`; NFR-11 budgets disk at 3× the data size, and FR-PRJ-02 asks for a single portable file.

**Decision.** The `.twp` stays one ZIP file for every size: entries STORED where they are large, ZIP64 fields past 4 GiB, so any ZIP tool opens it. A project folder exists only as the engine's working folder, never as a second exchange format. Format 0.2 adds optional caches per dataset, each tied to the `source.add` entry whose result it holds: `data/<id>/rows.parquet` (the typed values with their row IDs), `data/<id>/exceptions.parquet` (the source text of values that did not parse) and `data/<id>/notes.json` (what the reader noticed in the file). A checked dataset also gets `data/<id>/issues.json`: its issues, with their rows, accepted rows and comments, as they stood after the last entry that could change them (one of the dataset's own entries, or a change of the project area), named by `afterSeq`. They are listed in the manifest's `caches` and checksummed like every entry.

- **Caches never decide what the data is.** The audit log does. A reader that does not use caches (the TypeScript engine) verifies their checksums and replays from the originals; one that uses them still verifies their checksums, the audit chain and the dataset digests after replay, and any failure opens the project read-only.
- **Both engines read both.** The TypeScript engine reads format 0.1 and 0.2 and writes 0.1; the native engine writes 0.2 with caches. The conformance suite opens a native-saved project in the TypeScript engine, which rebuilds every dataset from the originals and must match every digest the native engine recorded.
- **Disk.** A saved 10 GB project holds the original (10 GB) and its caches (1.6 GB: 1.5 GB of working Parquet and 124 MB of check results); with the working folder that stays within 3× the data size (docs/benchmarks.md).
- **Check results (revised after the 10 GB benchmark).** The first version cached only what importing gave and ran the recorded checks again on open. On the 10 GB benchmark that was about 405 of the 605 seconds the open took, with the same memory and disk spill as the original checks. The issues cache now stands in for every entry up to the one it follows, as far as the dataset's issues go: check runs, re-checks after exclusions, acceptances and comments. Those entries' other effects, such as which rows are excluded, still replay. The checks still run again when the cache is missing, damaged or does not read back whole, and the conformance suite checks that they then raise the same issues. The cache cannot hold the results of rules the engine no longer has: a rule's results change only with its pack's version, and a check run recorded with packs other than the built-in ones stops the replay.

**Rejected.** A project folder (data and originals side by side) is faster to update in place but is not one portable file, and two formats would need two sets of integrity rules.

### 3.3 Decision D-14 (slice 2): the page reaches the native engine through its container

**Context.** The same UI build must drive the native engine: in the desktop edition, and before that in end-to-end tests of the native engine. Section 4.3 planned a development-only loopback bridge. A loopback network connection would put network code in the page and need a CSP that allows connecting to it, which section 12 rules out: the lint rules ban every network API in application code, and the production CSP limits `connect-src` to the page's own origin. The end-to-end suite must also keep running against the production build, CSP included.

**Decision.** The page asks its container for an engine. When the container defines `window.__tracewellHost`, an `EngineHost` with `open`, `write` and `read`, the app opens one engine session per page load and speaks the native engine's stdio framing over it (`hostTransport` in `engine-api`). Otherwise it starts the Lite engine in its worker. The container runs the native engine as a process and carries the bytes of its pipe.

- **Containers.** The Playwright harness (`tests/e2e/native-host.ts`) provides the host through page bindings. Each page load starts a new engine process and kills the previous one, as closing the app would, so recovery journals behave as after a crash. The desktop shell (phase D) will provide the same object over its own IPC.
- **Files.** A file the user picks in the page is a Blob, which exists only inside the page, so the transport sends its bytes. The desktop shell's file dialogs will pass paths instead.
- **Edition.** The shell names the edition by the engine it got: the native engine is the desktop edition's.
- **Testing.** The Playwright suite runs twice on the same production build: the `chromium` project with the Lite engine, and the `native` project with the native engine for every test not tagged `@lite`. Those tagged use what only the Lite engine has: the lowered-budget import. The conformance suite also runs every scenario through the host transport.

**Consequences.** There is no network code and no CSP change. The production bundle carries the bridge's client, a few dozen lines that stay inert unless a container provides a host. Under the CSP a page script cannot provide one: there are no inline or foreign scripts, so only the container can.

**Rejected.** A WebSocket from the page to the engine on 127.0.0.1: network code in the page, a CSP exception, and a separate build for the tests.

### 3.4 Decision D-15 (slice 3): coordinates are transformed by one exact implementation in both engines

**Context.** FR-PRC-02 asks for coordinate transformation with EPSG codes, every transformation logged, and section 17 planned PROJ in the native engine and proj4 in Lite. But both engines replay steps from the log and compare what they hold by digest (section 9.4): a project saved by one engine is replayed by the other, and the parity suite compares every value. Two libraries, and even one formula run on two platforms' `Math.sin`, give coordinates that differ in the last binary digit, so digests would differ and a replay would not verify.

**Decision.** Both engines transform coordinates with the same code, written twice: `src/geo/crs` in TypeScript and `geodesy.rs` in Rust, the same expressions in the same order.

- **Arithmetic.** The elementary functions (sin, cos, tan, atan, atan2, asin, log, exp, log1p, expm1, the hyperbolic functions and their inverses, powers) are built from IEEE 754 operations only (`+ - * /`, the square root, comparisons and the bits of a double), with the algorithms and constants of the FreeBSD fdlibm library. Neither language fuses a multiply and an add, so the same expressions give the same bits, in every browser and on every platform. They agree with the platforms' functions to 3 units in the last place.
- **Methods.** The formulas of IOGP Geomatics Guidance Note 7-2 (September 2019): geographic/geocentric conversion (method 9602), the Helmert transformations (geocentric translations, position vector, coordinate frame: 9603, 9606, 9607, reversed by changing every sign as the EPSG Dataset does), Transverse Mercator with the JHS formulas (9807) and Lambert Conic Conformal (9801, 9802). A change of datum goes through WGS 84 at zero ellipsoidal height.
- **Registry.** `src/geo/crs/registry.json` (version 2026.2, which added the ESRI name of each system, datum and ellipsoid for the Shapefile `.prj`), read by both engines, holds a curated part of the EPSG Dataset with each value checked against the published dataset: the WGS 84, ETRS89, RGF93, NAD83, GDA94, ED50, OSGB36 and NAD27 datums with their ellipsoids and their EPSG transformations to WGS 84 (with the stated accuracy and area of use), the UTM zones on those datums, British National Grid and Lambert-93. A system outside it is refused with its code.
- **Tests.** The methods reproduce the guidance note's worked examples: to every printed digit of its intermediate values, and to its printed eastings, northings and geocentric coordinates within 1 cm (some of those finals are a few millimetres off the note's own intermediates). Round trips close to under a millimetre within a datum and to a few centimetres across one. `src/geo/crs/__fixtures__/crs-vectors.json` holds the exact bits of each function over its domain and of 14 pairs of systems; the TypeScript tests and the native engine's tests both reproduce every bit.

- **The step.** `transform_crs` (`{ kind: 'transform_crs', toCrs }`) is a working step, like a unit conversion, so the checks see its result. It reads the dataset's geometry column, or else its numeric longitude and latitude columns (easting and northing for a projected system), and replaces each with a transformed column (`<column>~<code>`, its `derivedFrom` naming the source and the step); a change between geographic and projected renames the columns (Longitude, Latitude, Easting, Northing) and sets their role, unit (none or `m`) and quantity. A geometry is transformed position by position: a third ordinate such as a height is kept, a `bbox` member is dropped because it no longer bounds the geometry, and a geometry with a position the transformation cannot place becomes no geometry, as a point does. The working and output views then carry the target CRS (method `transform`, evidence naming the step) and the new geometry column, so the CRS checks, the export profiles and the manifests see the transformed data: British National Grid data transformed to WGS 84 can be exported as GeoJSON. The step is refused, with the reason and a fix, when the CRS is not known, when the data is already in the target, when either system is outside the registry, and when there is no geometry column and no numeric coordinate pair. Because conversions and transformations run before every filter and selection, any step whose views would not build is refused, in the preview, when applied and in a recipe plan: a transformation or replacing conversion added after a filter or selection that reads the column it replaces would leave that step without its column. The `step.apply` entry's payload records the transformation: from, to, every operation (the projection reversed, the datum transformations with their EPSG codes, methods and accuracies, the projection applied), the summed accuracy, the registry version and its source; the description names them, for example "Transform coordinates from EPSG:27700 (OSGB36 / British National Grid) to EPSG:4326 (WGS 84), through OSGB36 to WGS 84 (6) (EPSG:1314), accurate to 2 m". An edit of either source coordinate changes both transformed ones, and the native engine's partial re-check (section 3.1, Rechecks) re-runs the checks of both. The native engine computes the transformed columns in SQL with two scalar functions over `geodesy.rs`, `tw_crs_transform` for a coordinate pair and `tw_crs_geometry` for a geometry's JSON text. `listCrs` (protocol 0.7) lists the registry's systems for the Data › Transform coordinates… dialog, which previews the description and the first rows before and after.

**Consequences.** No geodesy dependency in either engine, and no grid files: transformations that need a grid (NTv2, NADCON) are not available, and each datum has one transformation to WGS 84, its EPSG default for the region; the log records which, with its accuracy. The registry grows by adding entries, each checked against the EPSG Dataset.

**Rejected.** PROJ in the native engine with proj4 in Lite, as first planned: results differ between them in the last digits, and proj4 follows the browser's `Math` functions, which differ between browsers. A grid-based transformation can be added later as a recorded result rather than a replayed computation, if it is ever needed.

---

### 3.5 Decision D-16 (slice 3): GeoPackage on an SQLite file format writer and reader of our own

**Context.** FR-IMP-02 and the GIS export profiles need GeoPackage (OGC 12-128), which is an SQLite database. The Lite engine runs in a browser worker, where SQLite exists only as a WebAssembly build of about a megabyte; the native engine could link SQLite. Two SQLite libraries lay out a database differently, so the two engines would write different bytes, and the parity suite compares every exported file byte for byte (section 13). DuckDB reads SQLite only through an extension it downloads, which the offline rule forbids.

**Decision.** Both engines write and read the SQLite file format (sqlite.org/fileformat.html) with code of their own: `src/formats/geopackage/sqlite.ts` and `sqlite.rs`, the same layout in the same order, as the FlatGeobuf, XLSX and Shapefile writers are.

- **Writer.** A bulk load: 4096-byte pages, each table's rows in rowid order packed into leaf pages as they come, interior pages built level by level above them, records past a page's share spilled to overflow pages by the format's rules, and the schema table on page 1, built last (when it does not fit there, page 1 becomes an interior page over leaves, as SQLite itself deepens it). Pages are numbered in the order they are finished, which is the order they are written, so the native writer streams a dataset of any size to the file and holds only one leaf and a list of finished pages. The automatic indexes that UNIQUE and PRIMARY KEY constraints imply are written too, so SQLite's own checks pass. Integers take the fewest bytes, as SQLite chooses them.
- **Reader.** Any database of the format, by SQLite or by us: any page size, reserved bytes, UTF-8 and UTF-16 text, interior pages, overflow chains, rows deleted in place, integers in REAL columns read as reals as SQLite reads them, and the columns and rowid alias of each table from its CREATE TABLE statement. Every page number and offset it follows is checked, and a page visited twice or a tree deeper than any valid one is refused, so a damaged or hostile file is refused rather than looped over. The native reader reads one page at a time from the file.
- **Tests.** Python's sqlite3 module (SQLite 3.53 here) is the oracle: every database the writer makes in the unit tests passes `PRAGMA integrity_check` and reads back as written, across deep trees, overflow, negative and 64-bit rowids, an automatic index and a sweep of schema sizes around the edge of page 1; and databases SQLite writes (page sizes 512 to 65,536, UTF-8, UTF-16LE and UTF-16BE, deleted rows) read as SQLite reads them. Each GeoPackage export is also checked by SQLite's integrity and foreign key checks in the browser tests.

**Consequences.** No new dependency and no WebAssembly in either engine; the GeoPackage export is the same bytes in both engines but for the time of the export. The writer writes only what a GeoPackage needs: tables, automatic indexes of one page, no free pages, no views, triggers or R-tree spatial index (QGIS and GDAL build one when asked). The reader reads tables; it does not run SQL. It also serves the GeoPackage import (section 6.3), which is checked against two GeoPackages that SQLite itself wrote.

**Rejected.** SQLite compiled to WebAssembly in Lite with the SQLite library in the native engine: a megabyte more for the browser, and two layouts that the parity suite could compare only by their contents. Reading GeoPackage through DuckDB's spatial or SQLite extension: downloaded at run time.

### 3.6 Decision D-17 (slice 4): rule-packs are signed files, checked offline against the administrator's policy

**Context.** FR-RUL-01, FR-RUL-02 and FR-RUL-04 deliver regulatory and reporting logic as signed, versioned `.twrules` files that install offline without reinstalling the application, with versions an administrator can lock. A pack changes what every check run reports, so a pack from an unknown source, or one changed after its publisher released it, must not install. Both engines must reach the same verdict on the same file, and a project must open with the same rules wherever it goes, including on a machine where the pack was never installed.

**Decision.**

- **What a pack is.** A rule-pack stays declarative, as the built-in packs are (section 7.8): its rules choose check primitives from the closed set of section 8.3, with their parameters, column selectors, severities, messages, explanations and sources. A pack holds no code, so installing one runs nothing; it can only report issues. It follows the rule-pack schema strictly: an unknown member, an empty selector, a repeated rule ID or the `system` primitive (kept for the engine's own issues) is refused.
- **File.** A `.twrules` file is JSON: `{ format: "tracewell-rules", formatVersion: "0.1", pack, publisher: { name, keyId }, signature }`. The signature is Ed25519 (RFC 8032) over the UTF-8 canonical JSON of the pack (section 9.4), so it does not depend on how the file is laid out. A key ID is the first 16 hexadecimal digits of the SHA-256 of the raw 32-byte public key. Publishers sign with `scripts/sign-rulepack.mjs`: `keygen` writes a private key readable by its owner only and prints the public key and its ID, and `sign` writes the file. No private key is kept in the repository; the tests make their keys as they run.
- **Policy.** The administrator's policy file, `{ format: "tracewell-policy", formatVersion: "0.1", trustedKeys: [{ name, publicKey }], lockedVersions: { <pack ID>: <version> } }`, names the publishers whose keys are trusted and the version each locked pack must have. The desktop engine reads it from the path its host passes (`--policy`) at each install, so a changed policy applies at once; the Lite edition takes its text when it is built (`VITE_RULEPACK_POLICY`). Without a policy no publisher is trusted, and no file installs.
- **Checks.** `installRulePack(file, reason)` (protocol 0.11) checks, in this order and with the same messages in both engines (`rules/signed.ts`, `rulepacks.rs`): a size of at most 1 MiB, JSON in UTF-8, the envelope, the pack's format, an ID that is not a built-in pack's, the policy's lock, a trusted key, the signature, rule IDs that no other pack uses, and a version that is not installed already. Another version of an installed pack replaces it; holding a version is the policy's work.
- **Record.** The install is the audit entry `rulepack.install`: the reason, the previous and the new `InstalledRulePack` (`id`, `version`, `title`, `sha256`, `publisher`, `keyId`, `rules`), and the pack itself in the payload. The log alone therefore holds every rule a check run used. A project opens with its packs on any machine, whatever its policy, and the signature is not checked again, because the hash chain covers the entry. Check runs run the built-in packs (the project's releases of them, decision D-47), then the installed ones in install order. A `check.run` entry records each pack's ID, version and the SHA-256 of its canonical JSON, and the project file stores that JSON for every version a run used (`rulepacks/<id>-<version>.json`). `ProjectSummary.installedPacks` lists the installed packs, and `listRulePacks` returns their rules after the built-in ones.
- **Coverage rules (R1, decision D-39).** A pack may also hold rules of the four coverage primitives, which look at a reconciliation's sites rather than a dataset's rows: check runs skip them, and a reconciliation checks them after the built-in OGMP pack's. The OGMP pack's ID and its rule IDs are refused at install, as the other built-in packs' are.

**Consequences.** One Rust crate, `ed25519-dalek` (verification only, without its default features), and none in TypeScript, where WebCrypto verifies Ed25519. Data › Install rule-pack… installs a pack with a reason; the status bar names the installed packs and, in its tooltip, who signed each. An install is not reverted: another version replaces the pack. The parity suite installs the same files in both engines and compares every refusal, the entries, the check runs before and after an upgrade, and each engine's project file opened in both engines without a policy.

**Rejected.** Packs as code (JavaScript or WebAssembly plugins): a pack could do anything, and both engines would need the same runtime. Signing the file's bytes rather than the canonical pack: a file indented again would no longer verify. Trust on first use, or a list of publishers built into the application: trust is the administrator's decision, made in the policy. Checking the signature again on every open: a project must open where the policy is different or absent, and the hash chain already shows a changed entry.

### 3.7 Decision D-18 (slice 4): local profiles with roles, and sign-off stamps read from the log

**Context.** FR-AUD-03 asks for local user profiles with the roles Analyst, Reviewer and Viewer, and FR-AUD-04 for a read-only Reviewer mode with comments and sign-off stamps; FR-VAL-04 lists assignment in the issues register. Tracewell has no server and no accounts: whoever sits at the computer chooses a profile. Until slice 4 every entry of a reopened project was recorded as the project's creator, whoever worked.

**Decision.**

- **Acting profile.** The engine holds who is working for the session, apart from the project's creator: `setProfile(profile)` (protocol 0.12) sets it, and `newProject` sets it to the creator. Every later entry records that profile as its actor, with its role (`role: "Analyst" | "Reviewer" | "Viewer"`), and a project file's `savedBy` is the actor of its `project.save` entry. `ProjectSummary.user` says who is working; `profile` remains the creator. An engine given no profile works as the creator, as before.
- **Roles.** One table, the same in both engines (`model/review.ts`, `roles.rs`), names each operation and the roles that may do it. An Analyst does everything but sign off. A Reviewer reads, comments on issues, assigns them, signs datasets off and saves the project. A Viewer only reads. Only an Analyst creates projects. A refusal is `ROLE_NOT_ALLOWED`, checked before anything else a call checks: "Jane is working as a Reviewer, who cannot edit cells." with the fix "Switch to an Analyst profile to edit cells.". The roles are a guard against slips, not security: anyone at the computer can choose any profile, which the audit log records.
- **Sign-off.** The decision `sign_off` (`status: "approved" | "changes_requested"`, with the reviewer's statement as its reason) is the entry `dataset.signoff`, refused for a dataset that has not been checked. A stamp changes nothing in the project. Each dataset's stamps (`DatasetSummary.signOffs`) are read from the log alone: a stamp records the first later entry that changed the dataset's data or issues (an import, an override, a check run, an edit, an acceptance, an exclusion, a step or its removal, a recipe run, a project-area change, or the revert of one of them), so a stamp shows whether it still covers the dataset as it stands. An export states the dataset's latest stamp: the manifest's `signOff` member and the README's `SIGN-OFF:` line.
- **Assignment.** The decision `assign_issue` gives an issue to a person by name (1 to 100 characters), or to no one, with a reason: the entry `issue.assign`, with the previous and new assignee. `Issue.assignee` holds it, the issues register shows it, and the native issues cache keeps it.
- **Local profiles.** The app keeps the profiles used on the computer, each with its role, and the last one, which starts the next session. The first start asks for a name and a role; File › Switch profile… picks another profile or makes a new one. A Reviewer or Viewer starts without a project and opens one. Commands their role may not use are disabled, the grid does not edit, and a banner says which mode is on.

**Consequences.** The audit log now says who did what, whichever profile reopened the project. Stamps need no state of their own, so they replay, recover and reopen with the log, in both engines. The parity suite compares every refusal, the comments, assignments and stamps, a superseded stamp, an export's statement and each engine's project file reopened in both.

**Rejected.** Passwords or signed entries per profile: they need key management for every user, and a local password protects nothing on a shared computer. Making a sign-off lock the dataset: an Analyst's correction must stay possible, and the stamp then shows that the data changed after it.

### 3.8 Decision D-19 (slice 4): comparisons read two sides in memory, by one set of rules in both engines

**Context.** FR-AUD-05 asks for a comparison view: two dataset versions or two periods side by side, with the differences explained. In practice that is a re-sent file against the one first received, last month against this month, or the working data against the output an export would take. Both engines must give the same answer, text included, as the parity suite requires of every protocol call.

**Decision.**

- **Call.** `compareDatasets(request)` (protocol 0.13) is a job whose result is a `Comparison`. It records nothing, so every role may compare. Each side is a dataset, a stage (`working` or `output`) and an optional period, `[from, to)` on the side's first date or date-time column with the time role.
- **Matching.** Rows match by key columns both sides have, as the same rows when both sides are one dataset, or else by position. A key that does not identify each row is refused, with the first repeated key named; totals compare instead. Key columns the two sides name differently are paired since decision D-51 (section 3.40), and a value's difference is split by its factors since decision D-55 (section 3.44).
- **Totals.** With `totals`, each side first becomes one row per key group (one in all without a key): its row count and the sum of each number column both sides have, added in row order so that both engines reach the same double. This is how two periods compare: last month's and this month's totals per well.
- **What it says.** It lists every column, from either side, with its type and unit on each side and the matched rows whose values differ in it, by canonical cell (section 9.4), or, for chosen number columns, by more than a tolerance (decision D-51). It counts the matched rows, the rows only on one side and the differing values, and lists the first 1,000 differences: in left order, then the rows only on the right. Each difference says why, where the project knows: the cell was edited on that side (entry, who, the reason), the output's filters leave the row out, or the row is outside the other side's period. Summary lines say how rows matched, what differs, the columns only one side has and units or types that differ.
- **Limits.** Each side's rows are read into memory, at most 500,000 a side, in both engines; a larger side is refused with a fix. Comparing larger data in SQL in the native engine is a later step.

**Consequences.** Review › Compare… opens the view: two side pickers, the key columns both sides have, totals, the summary, the columns and the differences. The parity suite compares the answers to every scenario and every refusal; the end-to-end suite compares two imports of one file in both editions.

**Rejected.** A comparison as a recorded step or decision: it changes nothing, so it has nothing to record. Matching rows by their text in the native engine's SQL: the two engines would then disagree on numbers written differently (1 and 1.0) and on text against numbers.

### 3.9 Decision D-20 (slice 4): a resample is the output's last step, its periods worked out in row order by both engines

**Context.** FR-PRC-03 asks for time-series resampling and aggregation with explicit handling of gaps: monthly figures per well from daily reports, daily ones from hourly historian data. A period with no readings is not a period of zero production, so a gap must stay visible. Both engines must agree on every value, as the parity suite requires.

**Decision.**

- **Step.** `resample` is a step kind (protocol 0.14). It names a date or date-time column, an interval (hour, day, week, month, quarter or year), the columns that tell series apart (none for one series), the values to aggregate (a column and a method each: sum, mean, min, max, first, last or count, and since decision D-45 a time-weighted mean, a total over time or the hours with a value) and what to do with empty periods (`mark` or `omit`). It reads the output so far, after every filter and selection, and is the last step: a step after it is refused, with the fix (remove the resample, add the step, resample again).
- **Periods.** Periods start in UTC, unless the step names a time zone or a day start (decision D-44). A week starts on Monday (ISO 8601) and a quarter in January, April, July or October. A date column cannot be resampled by the hour. Rows without a time are left out.
- **Values.** Each method reads the period's non-null values: first and last by time, ties by row order; sums and means added in row order, so that both engines reach the same double. A sum of a rate is refused, since it is not an amount; the mean is the average rate, and the total over time of decision D-45 is the amount. Count counts the non-null values, and a Rows column counts the period's rows.
- **Gaps.** With `mark`, every period between a series' first and last is listed; an empty one has no values, a count of 0, Rows 0 and Gap true. Only a reading held across it gives it time-weighted values (decision D-45). With `omit`, only periods with rows are listed. No value is ever filled in.
- **Output.** One row per period of each series: the series columns, `Period`, one column per value named after its source and method (`Oil (mean)`, with the source's unit and quantity except for counts), `Rows`, and `Gap` when marked. A made column's ID is its source's with an `~agg-` suffix, which no unit code has. The output has no CRS or geometry column. Its rows carry no edits or issues and are located by their place in the resample; a comparison matches them as a table of their own, by key or by position.
- **Limits.** At most 1,000,000 rows, empty periods included; a larger resample is refused at preview and apply, with a fix. The TypeScript engine builds the periods in memory. The native engine reads the output once in row order and keeps the periods as a DuckDB table, which the output view, the exports and the digests read.

**Consequences.** Data › Resample… opens a dialog: the time column, the interval, the series columns, the values (offering only the methods a column allows) and the empty periods, with a preview of the step and the rows it makes. Exports, project files and digests take the periods like any output, and a recipe repeats the step on new data. The parity suite compares previews, schemas, rows, exports, comparisons, recipes, project files and every refusal; the end-to-end suite resamples daily wells to months in both editions.

**Rejected.** Filling empty periods (the last value carried forward, interpolation or zero): a filled value looks like a reading, and FR-PRC-03 asks for gaps to be explicit. Resampling the working view: it changes the rows' grain, so the checks, edits and lineage of the working rows would no longer apply to it. Periods in local time: they need each zone's daylight-saving rules and days of 23 or 25 hours, while UTC periods mean the same everywhere. Decision D-44 revisits this for days, once both engines held the zone registry of decision D-43; hours stay in UTC.

### 3.10 Decision D-21 (slice 4): calculated columns carry their unit by stated rules, and compute each operation alike in both engines

**Context.** FR-PRC-04 asks for joins, filters and calculated fields without writing code. Filters exist (section 7.7); this decision covers calculated columns, the ratios, sums and differences engineers derive every day: a gas-oil ratio, net oil from gross and water cut, a pressure drop. A value whose unit is wrong does more harm than a missing one, and the two engines must agree on every value.

**Decision.**

- **Step.** `calculate` is a step kind (protocol 0.15) that adds one column: a name, and a calculation that is a number column, a number, or an operation (add, subtract, multiply, divide) on two calculations, at most 20 operations. The dialog builds it without code: a first value, then each operation in turn, applied left to right. It is a working step, run with the conversions before every filter, so the checks, filters, selections, resamples, exports and recipes see the new column; it sits after the last column it reads, and its ID is its first column's with a `~calc_` suffix made from its name.
- **Units.** Values are added or subtracted only in one unit; a number takes the unit of the value beside it. A difference of two temperatures or pressures is in the difference unit (`degC − degC` is `delta_degC`, `psig − psig` is `delta_psi`), so a later conversion does not apply an offset to it, and a reading plus or minus a difference in its own unit is a reading again. Absolute and gauge pressures are never combined, since they differ by an atmospheric pressure the data does not give; units of one quantity must be converted first; unlike quantities are refused. Multiplying or dividing by a number keeps the unit (a conversion step changes units, with its cited factor), and so does multiplying or dividing by a `fraction`; any other product or ratio has no unit, and the user names the column with its unit (`GOR (Mscf/bbl)`). Each refusal names both sides and the fix.
- **Values.** Each operation reads two doubles: no value when either is missing, when it divides by zero or when the result is not finite, and +0 for zero. The native engine computes each operation through a DuckDB scalar function of its own, so an overflow gives no value rather than an error, and both engines reach the same doubles.
- **Lineage.** The column records the first column it reads as its source, and the step's entry names every column it reads. A cell's lineage therefore shows that column's origin and edits with the step; an edit of any column it reads re-checks it in both engines.

**Consequences.** Data › Calculate column… opens the dialog, with a preview of the step, its unit and the first values. The parity suite compares previews, values (missing values, a division by zero, an overflow and an underflow included), units, checks on the new columns, an edit, lineage, a filter, an export, a recipe run, project files and every refusal; the end-to-end suite calculates a gas-oil ratio in both editions.

**Rejected.** A formula language: it is code to write and read, and errors in it are found late; the form leaves no syntax to get wrong. Unit algebra over compound units (`Mscf/d ÷ bbl/d = Mscf/bbl`): the registry holds cited units only, and a made-up code would pass as one. Lineage of every column a calculated cell reads: the lineage format names one source; the step entry carries the rest until a later protocol widens it.

### 3.11 Decision D-22 (slice 4): a join is a lookup of the other dataset's output as it was when the step was recorded

**Context.** FR-PRC-04 also asks for joins: a well list's operator, depth or licence beside daily production, an allocation factor beside each meter. Two datasets now meet in one view, and a careless join doubles rows or changes values silently when the other side changes. The audit log must replay to the same data, and both engines must agree.

**Decision.**

- **Step.** `join` is a step kind (protocol 0.16): another dataset of the project, pairs of key columns (a column here and one of the other output), and the other output's columns to add, each with its name here. It is a working step, so the new columns are checked, filtered, calculated with, resampled, exported and kept by recipes; they sit after the last key column, and each ID is the first key column's with a `~join_` suffix made from its name.
- **Lookup.** Each row here takes the values of the one row of the other output whose keys equal its own, compared as canonical cells (`1` and `1.0` are one key; text is compared exactly), or no values when none does; a missing key matches nothing. Rows are never added or doubled: an other output that holds a key twice is refused, naming the first repeated key in row order, and the preview counts the rows here that find no match (`StepPreview.unmatched`).
- **As recorded.** The step reads the other output when it is recorded and keeps what it read: the TypeScript engine as a map from key to values, the native engine as a DuckDB table (`tw_join_<seq>`) that each added column looks its row up in. Replaying the log reads it at the same point in the history, so a project file reopens to the same data. Later edits, steps or exclusions of the other dataset do not reach the step; a new join reads the other output as it is then. An edit of a key here finds the row for the new key.
- **Checks.** Key columns must hold values of one family (text, numbers, dates, date-times or true/false); geometry columns are neither keys nor added; a dataset is not joined to itself; names must not clash; at most 1,000,000 rows of the other output are read. Each refusal names the column or the key and the fix.
- **Recipes.** A recipe maps the key columns here like any other columns and keeps the other dataset's ID, so it joins the same dataset of the project it runs in.

**Consequences.** Data › Join columns… opens the dialog: the other dataset, the key pairs (starting from columns both name alike), the columns to add with their names, and a preview of the step and the rows that find no match. The parity suite compares previews, schemas, rows, issues, a later change of the other dataset, a key edit, lineage, a filter on a joined column, an export, a two-key join on a date-time, a recipe run, project files and every refusal; the end-to-end suite joins each well's operator in both editions.

**Rejected.** Joins that follow the other dataset live: a change there would change this dataset's values and issues with no entry of its own, and replay would depend on every later change to both. Many-to-many and one-to-many joins: they double rows, and every row ID, edit and lineage of the dataset would move. Fuzzy or case-insensitive keys: a match must be exact to be auditable; a calculated or overridden column can normalise keys first.

### 3.12 Decision D-23 (slice 4): conventions per contract and per rule-pack; a pack runs only where its conventions agree

**Context.** FR-CNV-02 sets conventions per project, per contract or per rule-pack, and FR-CNV-03 makes mixing conventions within one calculation an error. One project often serves several agreements, each with its own reference conditions, energy unit or tonne-to-energy factor, and a reporting rule-pack is written for one set of conventions. A check written for 15 °C applied to data at 60 °F, or a ratio of two standard volumes at different conditions, gives a wrong answer that looks right.

**Decision.**

- **Contracts.** A contract is a named set of the conventions of section 7.5a. `set_contract` (protocol 0.17) adds one or sets its conventions (`contract.set`, with the old and new contract), and with conventions of null removes it, which no dataset may still be under. `assign_contract` places a dataset under a contract, or back under the project's conventions with null (`dataset.contract`). Both need a reason and are revertible; a revert that would remove a contract a dataset is under, or put a dataset back under a removed contract, is refused. `ProjectSummary.contracts` lists them in the order they were added, and `DatasetSummary.contract` names a dataset's.
- **A dataset's conventions.** A dataset works to its contract's conventions, else the project's. The status bar shows those of the dataset in front of the user and the contract's name; an export states them, in the manifest and the README.
- **Per rule-pack.** A signed pack may state conventions (`RulePack.conventions`, signed with the pack). Its rules run on a dataset only when the dataset's conventions agree: each convention the pack states is set alike (a tonne-to-energy factor by its factor and unit). A check run records the packs it ran on that dataset, so an export lists exactly the rules behind its issues. When a change of the project's conventions, of a contract or of a dataset's contract changes which packs apply to a dataset, the dataset's checks run again, as for any change that alters its issues.
- **No mixing (FR-CNV-03).** A calculated column that reads standard volumes or standard volume rates at two reference conditions is refused, naming both columns and their conditions, before its units are checked. Adding values in two units, and converting a standard volume to other reference conditions, were refused already (decision D-21 and section 7.7).

**Consequences.** File › Conventions… sets the project's conventions, a contract's or a new contract's, and removes a contract; Data › Contract… places the dataset in front of the user under one. The built-in packs state no conventions and run everywhere, so a project without contracts or such packs checks as before. The parity suite compares the entries, every refusal, the reverts, the check runs before and after each change, the exports and each engine's project file reopened; the end-to-end suite adds a contract and places a dataset under it in both editions.

**Rejected.** A pack's conventions replacing the data's: a check would then silently judge data against conditions it was not measured at. Refusing to install a pack that some dataset's conventions disagree with: the same project rightly holds data under several agreements. New engine-raised issues for a pack that does not apply: they would change the built-in system pack and every project's check runs; the check run's own record of the packs it ran says it.

### 3.13 Decision D-24 (slice 5): a bill of materials and the licence texts in every build, from the lockfiles

**Context.** NFR-08 asks for a published software bill of materials, and the permissive licences of what Tracewell bundles (MIT, ISC, BSD) ask that their notices travel with every copy. The production bundle keeps no licence comments, and the hand-kept lists in NOTICE and the licences dialog had fallen behind the dependencies: MapLibre, PMTiles and the Parquet libraries were missing. The Desktop edition also ships the native engine and the crates it links.

**Decision.**

- **Two files per edition.** Every build writes, beside `index.html`, `sbom.cdx.json` (a CycloneDX 1.6 bill of materials) and `third-party-licences.txt`. The bill names the product, with its version, licence, author and edition, and each component with its version, package URL, licence expression, checksum and the components it depends on. The text file gives each shipped component's licence text in full.
- **From the lockfiles.** `scripts/sbom.mjs` reads every production package in `package-lock.json`, with npm's integrity hash as the checksum and dependencies resolved the way npm loads them; development packages are left out. The Desktop edition adds the engine and every crate it reaches through normal and build dependencies. These come from `cargo metadata --locked --offline`, filtered to the build machine's platform, with the checksums in that build's Cargo.lock. A crate reached only through a build script or a procedural macro runs while the engine compiles and is not in the binary. It is listed with scope `excluded`, and its licence text is not shipped.
- **Reproducible.** There is no timestamp and no serial number, and every list is sorted by code unit, so the same lockfiles give the same bytes on any machine.
- **Complete, or no build.** A component without a licence on the allow-list, a checksum or a licence text fails the Lite build and the pipeline's `sbom` stage. A package that ships no licence file takes its text from `licence-texts/<npm|cargo>/<name>.txt`, copied from its source repository or its README, and saying which. Today that covers pmtiles, saxes, murmurhash-js and the duckdb crate.
- **Where.** A Vite plugin (`twSbom`) writes the Lite pair into every build and serves it from the development server. Packaging the Desktop edition runs `npm run sbom:desktop` after the engine's release build, which replaces the pair. The `sbom` stage, after the native stage, builds and checks both editions' pairs.
- **In the app.** Help › About Tracewell and Help › Open-source licences name the main libraries from one list (`ui-shell/licences.ts`) and link to both files. The links download rather than open, so the workbench stays in place. A test holds that list, and NOTICE, to package.json's production dependencies and the lockfile's licences.

**Consequences.** A dependency change reaches the bill without editing anything by hand, and one without a licence text stops the build until its text is kept. The Lite bill lists 44 packages. On Linux the Desktop bill adds the engine and the 91 crates it links, and marks 53 build-only crates excluded. Still open: DuckDB's bundled sources include third-party C and C++ libraries (its `third_party` folder, such as brotli, fmt, re2 and zstd) whose notices DuckDB's source archive does not carry. Adding them to the Desktop text file is part of the Windows packaging step.

**Rejected.**

- Committing the bill to the repository. Cargo.lock is generated on each machine (section 14), so a committed Desktop bill would be wrong on the next machine, and a check that it is current would fail for reasons outside the change.
- A third-party bill-of-materials generator. It would add development dependencies that run code during the build, against the posture of section 12, to produce what a short script writes deterministically.
- SPDX documents instead of CycloneDX. Either would serve; CycloneDX carries checksums and the dependency graph compactly, and common vulnerability tools read it.

### 3.14 Decision D-25 (slice 5): a PDF report in the standard fonts, the same bytes from both engines

**Context.** FR-EXP-01 lists a PDF report among the destination profiles. It is a document a manager, reviewer or verifier reads, prints and signs: what a dataset is, where it came from, how it was checked and changed, and what was decided. The other profiles deliver data for programs; this one delivers an account for people. Like every profile, it must be read back before it is offered, and both engines must write it alike.

**Decision.**

- **A profile like the others.** `pdf` writes `report.pdf` into the usual package, beside README.txt, manifest.json, audit.jsonl, issues.csv and CHECKSUMS.sha256. The report describes the data and does not hold it; the manifest's column digests and data digest tie it to the exact output. It is never refused and needs no substitution.
- **Content.** A title and subtitle (project, export, time, owner, version), then a Summary: dataset, rows, columns, excluded rows, open issues, the conventions and latest sign-off when there are any, the unit registry and the data digest. Then Sources, Rule packs, Steps, Assumptions, Columns (each with the SHA-256 of its values), Issues, Decisions (every audit entry: number, time, who, action, reason) and a closing note on how to verify the package. It is built from the same input as the package's other files, so it agrees with them.
- **Standard fonts.** Helvetica, Helvetica-Bold and Courier, which every PDF reader has, are named and not embedded, in WinAnsiEncoding. Text is composed (NFC) and white space joined, and Tracewell's own symbols (−, →, ≤, ≥, ≠) are spelled out. Any other character the fonts lack shows as "?", and a note at the top says how many and that the package's files hold the exact text. The document information (title, author, subject) is UTF-16 and keeps every character.
- **Exact layout.** A4 pages, every length a whole number of thousandths of a point and every font size a whole point, and widths from Adobe's metrics of the standard fonts: the layout is integer arithmetic. Tables repeat their header on each page they run to, a heading stays with the first lines that follow it, and pages are numbered.
- **Reproducible bytes.** The only time in the file is the export's, and nothing is random: the document ID is a digest of the file before it. Content streams are not compressed, since two deflate implementations need not agree. Both engines therefore write the same bytes for the same document. A golden file, which both engines' unit tests write, proves it; the parity suite shows both build the same document from the same project.
- **Read-back.** In each engine, a reader apart from the writer checks four things. `RB-OPEN`: the file opens, with its cross-reference table, every object where the table puts it, and the page tree. `RB-PDF-STRUCTURE`: A4 pages in the three fonts, and the document information. `RB-PDF-TEXT`: every line in its font, size and place, as laid out. `RB-PDF-CONTENT`: the report names the data digest and every source, rule-pack and column checksum. In the browser tests, pypdf and poppler read the file independently and find every column digest.

**Consequences.** The Export centre offers "Report for reading and sign-off (PDF)" for every dataset, and recipes can name it. A report runs to as many pages as the audit log needs, and the file grows with it, uncompressed. The report is not tagged for screen readers (PDF/UA) and cannot show non-Latin scripts. Both wait for an embedded Unicode font, which comes with the interface's translation work (UI-09) and its right-to-left shaping.

**Rejected.**

- Printing the web view to PDF. It would depend on the browser and its fonts, could not be read back or checked, and would differ between the editions.
- A PDF library. None of the small ones writes the same bytes in both languages, and a large one would bring code into the bundle for little more than this report needs.
- Embedding a Unicode font now. It would add about half a megabyte to every report, or need a font subsetter in both engines, and still could not set right-to-left scripts without shaping.

### 3.15 Decision D-26 (slice 5): WCAG 2.2 AA held by the build, with alternatives to dragging

**Context.** UI-05 and NFR-12 ask for WCAG 2.2 AA. The browser tests ran axe on a few screens and failed only on serious violations. They had not opened the import preview, the dialogs or the menus, and checked nothing axe cannot: target size, focus contrast, dragging, reflow and text spacing. A first pass over every state found two violations (a 4.37:1 green, and a scrolling preview that the keyboard could not reach) and controls of 22 pixels in the compact density. It also found field borders at 1.4:1, a focus ring invisible on accent-filled buttons, dialogs wider than a narrow window, and no way to size panels or draw a map area without dragging.

**Decision.**

- **An audit that runs with every build.** `tests/e2e/a11y.spec.ts`, in both editions, opens every view, dialog and menu in both themes and both densities. It fails on any violation of axe's WCAG 2.0, 2.1 and 2.2 A and AA rules, whatever the impact. It also checks:
  - pointer targets of 24 CSS pixels in every state, applying the criterion's exceptions;
  - a focus ring of 2 pixels and 3:1 at each tab stop that nothing covers;
  - reflow at 320 CSS pixels;
  - the criterion's text spacing;
  - the live announcement of a job's end.
- **Tokens that keep contrast.** Text colours keep 4.5:1 on every surface (the light green is now #1b7548), and a new `--tw-control-border` keeps fields and splitters at 3:1. On an accent-filled button the focus ring is drawn in the button's text colour.
- **Targets of 24 pixels.** Buttons, menu items, tabs and fields are at least 24 pixels high in either density, and icon and link buttons at least 24 wide. Check boxes are targeted through labels of that size, and a tab's close mark fills the end of its tab.
- **No dragging needed.** View › Panel sizes… sets the project tree, properties and bottom panel in per cent (the docks, since decision D-27). An area on the map is drawn with two clicks as well as by dragging.
- **The splitters stay thin.** A splitter 4 pixels wide takes no clicks meant for the panes beside it. Widening its hit area to 24 pixels made presses near a pane's edge resize the pane, and Panel sizes… is the equivalent the criterion allows.
- **Status and structure.** A polite live region says when a job finishes, fails or is cancelled, and the issue count is a status message. The window title names the view and the project. Regions that scroll take focus, and dialogs fit any window and scroll within themselves.

**Consequences.** `docs/tracewell-accessibility.md` reports conformance criterion by criterion, with how each is met and tested. The compact density is a little less compact: its rows are 24 pixels and its controls no smaller. Screen-reader testing (NVDA, JAWS, Narrator, VoiceOver) is still to do on the Windows desktop build, and the PDF report is not tagged (decision D-25).

**Rejected.**

- Treating axe as the audit. It cannot measure targets, focus rings, dragging, reflow or spacing, which are most of what WCAG 2.2 added.
- Failing only on serious violations. A moderate violation is still a failure of a success criterion.
- Wider splitter hit areas. They take presses meant for the panes, which the map test showed.

### 3.16 Decision D-27 (slice 5): docks for the panels, and layouts saved by name

**Context.** UI-06 asks for dockable panels and saved layouts. The frame had fixed places: the project tree on the left, properties on the right, and Issues, Log and Jobs as tabs below. Only their sizes could change, by dragging or with View › Panel sizes… (decision D-26). Some people want the grid wide with the issues beside it; a reviewer wants the log in view. Nobody could move or hide a panel, or keep an arrangement for later.

**Decision.**

- **Three docks, five panels.** The frame has a dock on the left, one on the right and one at the bottom, around the views. Project, Properties, Issues, Log and Jobs can each go in any dock or be hidden.
  - A dock with one panel shows its title. A dock with several shows them as tabs, using the WAI-ARIA tabs pattern (arrow keys, Home and End).
  - A dock with no panel takes no room, and its splitter goes with it.
- **Arranged without dragging.**
  - View › Panels… puts each panel in a dock or hides it. The button at the end of each dock opens it too.
  - View › Project panel, Properties panel, Issues panel, Log panel and Jobs panel bring a panel to the front of its dock. A hidden panel comes back in the dock it started in.
  - View › Panel sizes… sizes only the docks in use.
  - Everything is done with commands and dialogs, which WCAG 2.2 2.5.7 asks for anyway.
- **Nothing waits on a panel.** The frame mounts the dialogs that commands open, not a panel. They open the same way whether a panel is docked, behind a tab or hidden.
- **A layout.** A layout records three things: where each panel is, which panel is in front of each dock, and how large each dock is. The model is pure (`ui-shell/layout.ts`), and its unit tests cover:
  - moving, hiding, showing and arranging panels;
  - dock sizes and their limits;
  - reading a stored layout back.
- **Saved by name.** View › Layouts… does four things:
  - saves the current layout under a name of up to 40 characters (a name already in use, in any letter case, replaces that layout);
  - applies a saved layout;
  - applies the default layout;
  - deletes a saved layout.
- **Kept on the computer, not in the project.** The current layout and the saved ones are interface preferences. Like the theme and the density, they are kept in the local storage of the browser or desktop window. A project opened on another computer keeps its data and its log, and takes that computer's layout. Anything read back from storage is checked:
  - unknown panels are dropped;
  - a panel in two docks stays in the first;
  - sizes are brought within their limits;
  - anything unreadable gives the default layout.

**Consequences.** In both editions, the browser tests:

- move a panel, hide one and bring it back;
- use a dock's tabs from the keyboard;
- save, apply and delete a layout, and find it again after a reload.

The accessibility audit opens the two new dialogs. Panels stay inside the main window. Panels in windows of their own, and layouts across several monitors (UI-06's multi-monitor support), wait for the Tauri shell on the Windows build runner, which can create and place windows.

**Rejected.**

- Dragging panels between docks as the way to move them. Dragging needs an equivalent anyway (2.5.7). Drop targets in a frame that also has splitters are hard to hit and hard to make accessible. The dialog does all of it.
- Floating panels inside the window. They cover the views, and their positions mean nothing in a window of another size.
- Keeping the layout in the project file. A layout belongs to a person and a screen, not to the data. Each rearrangement would change the project, and the layout would travel to people with other screens.
- A docking library. The frame's splitter library already sizes the docks, and the rest is a few pure functions over a small model. A library would add drag and drop, which the interface does not need.

### 3.17 Decision D-28 (slice 5): redo makes an undone change again

**Context.** UI-06 asks for undo and redo of every action. Edit › Undo last change… records a revert with a reason (FR-AUD-02), and both engines apply it by taking the change's effect back. There was no redo. The log is append-only, and a revert cannot itself be reverted. So the log reads in one direction: an entry is in force, or a later entry reverted it, and nothing reinstates it.

**Decision.**

- **Redo makes the change again.** Edit › Redo last undone change… (Ctrl+Y) takes the change undone most recently and makes the same decision again, or applies the same step again as a job.
  - The log records it as a new entry with a reason of its own.
  - The reason prompt starts with the reason the change first had.
  - Like Undo, Redo is for an Analyst, on a project that can change.
- **Nothing new in the engines.** A redo is an ordinary edit, acceptance, exclusion, step, override or project-area change, and both engines check it as one. It needs no new protocol method, no new kind of entry and no reverting of reverts. A redone change can be undone again.
- **What can be redone.** The changes undone in this session can be redone, the most recently undone first, as long as the project changes in no other way.
  - Saving and exporting change nothing in the project, so a redo outlasts them.
  - Any other entry in the log ends the redo, and so does opening another project.
  - Undo keeps its own rule: it takes back the newest change not yet taken back.
- **Where it lives.** The interface keeps the stack of undone changes.
  - A pure module (`ui-views/redo.ts`) turns an entry into its decision or step, and decides whether the stack still holds against the log. Unit tests cover both.
  - A watch on the head of the log moves the stack on past saves and exports. The menu therefore offers Redo only when it will work.

**Consequences.** In both editions, the browser tests:

- undo an edit, save, and redo it with Ctrl+Y;
- undo a unit conversion and redo it;
- check that Redo is no longer offered once another change is made.

The log shows every redo as the change it is, with its reason, after the revert it follows. Redo does not outlast the session. A change undone in an earlier session has to be made again by hand.

**Rejected.**

- Reverting a revert. Both engines would need a new rule for each kind of change: the edit's value put back, the rows excluded again, the step back in its place. The log would also have to say which revert is being taken back. Making the change again gives the same result with the rules the engines already have.
- Keeping redo across sessions by marking redo entries in the log. That needs a new field on every redo entry and a protocol change, for a feature used straight after an undo.
- Ending the redo when the project is saved. Saving changes nothing in the project, and people do not expect saving their work to lose a redo.

### 3.18 Decision D-29 (slice 5): a translatable interface, mirrored for right-to-left languages

**Context.** UI-09 asks for an interface that can be translated, including into right-to-left languages, with English first. Every message was written in English in the components, and the frame's layout, keys and styles assumed left-to-right writing. Tracewell is used where Arabic, Farsi and Hebrew are written, and its users' own data (file, well and dataset names) can be in any script.

**Decision.**

- **English text is the message's identity.** Each message stays written in English in the code and goes through `t` (or is marked with `msg` where it is defined and translated where it is shown, as command labels are). This is the gettext model. The code stays readable, English needs no catalog, and a message a translation lacks shows in English.
- **A small message format.** Messages use a part of ICU MessageFormat:
  - `{name}` puts in a value, numbers grouped as the language writes them;
  - `{count, plural, =0 {…} one {…} other {…}}` chooses by number, with `#` for the number;
  - a sentence with a link or emphasis inside keeps it in the one message, marked `<b>…</b>`, so a translation can move it; the marks become elements and are never read as HTML.

  The parser is pure (`ui-shell/i18n.ts`) and unit-tested, and a message it cannot read shows as written.
- **The language is an interface preference.** View › Language… lists the languages, each named in its own language and marked with it (WCAG 3.1.2). The choice is kept with the theme and density, and the page's `lang` and `dir` follow it (3.1.1).
- **Two pseudo-languages check the work.**
  - Pseudo-accented English accents and lengthens every message in brackets. A message that shows plain was missed, and one that is cut short shows where.
  - Pseudo right-to-left English sets every message right to left and mirrors the frame.
- **The frame mirrors.**
  - The styles use logical properties (start and end, not left and right), so margins, borders, positions and alignment follow the language's direction.
  - The menu bar, the dock tabs, the project tree and the grid take Left and Right as the eye sees them.
  - The docks keep their names by the side of the window they are on: in a right-to-left language the Project panel's dock is the right dock.
  - The splitter group works in screen terms (a drag or an arrow to the left moves a splitter left), so it stays left to right, with its panes in mirrored order.
  - A number reads left to right in any language, so "-5" keeps its sign in front, and a map is not mirrored.
  - The user's own names are laid out in their own direction (`dir="auto"`, `<bdi>`).
- **An engine writes a message with its values apart.** An engine writes each error's message and fix in English with `tx`: `` tx`Dataset ${id} has no row ${row}.` `` in the TypeScript engine, `tx!("Dataset {} has no row {}.", id, row)` in the native one. Both give the English text, the template "Dataset {0} has no row {1}." and the values as text. `EngineErrorData` carries the template and values of the message and of the fix (`messageText`, `fixText`, protocol 0.18) beside the English, and the interface shows them in the language chosen.
  - The values are numbered, not named, because the native engine's format strings number them too. A value is shown as the engine wrote it, so a row number or an EPSG code is never regrouped as a number of the language.
  - A message written as plain text, or a template the format cannot read, shows as written.
  - A value can itself be a text written with `tx`, kept as a part (its own template and values) and translated before it fills its place. A list of parts is joined with `joinTexts` (`join_texts`), so "lines, points and polygons" translates part by part and the language decides how a list reads.
  - The parity suite checks that both engines send the same template for every refusal, preview, issue, step and recipe plan it compares.
- **The engines' other texts carry their templates too (protocol 0.21).** A text the interface shows from an engine has its template and values beside its English, in a member named after it:
  - a job's phase (`JobProgress.phaseText`);
  - a row's or a cell's locator (`locatorText`) in a row window, an issue's occurrences and a cell's lineage. A workbook cell's reference, such as Sheet1!C17, reads the same in every language and is its own template's only value. An audit entry's locator stays English, as the log does;
  - why a map places nothing and the fix (`PlacesWindow.unplaced` and `DensityGrid.unplaced`, `reasonText` and `fixText`);
  - why an export profile is refused and the fix (`ExportProfileStatus.reasonText` and `fixText`); the `EXPORT_REFUSED` error carries the same templates.

  Each member follows its English member, in the same order in both engines, and a text the engine wrote without a template shows as written. Sentences that were put together from English fragments are whole sentences now: a refusal for data in "an undeclared coordinate system" is its own sentence, and one for latitude and longitude columns is a different sentence from one for easting and northing columns.
- **An issue's texts carry their templates (protocol 0.22).** An issue has its rule's title, its message, and its rule's explanation and source, each followed by its template and values (`titleText`, `messageText`, `explanationText`, `sourceText`):
  - A rule's title, explanation and source are their own templates, with no values.
  - A rule's message names its placeholders ("{count} rows have no value in {column}."). The engines number them in the order they first appear, as `ruleText` (`rule_text`) does, so the template is "{0} rows have no value in {1}." A count, a column's name, a unit and examples from the data are values as written.
  - The engines' own words in a message are parts, translated in their turn: "the dataset" for an issue about no column, "well_id and date" for a duplicate key, "for the same well_id" for a time series, the physical limits ("minimum 0, maximum 100"), "mostly m; also ft", the column type a value could not be read as, the day and month order assumed, and "an undeclared coordinate system".
  - The template's extractor reads the built-in rule packs, so their rules' texts are in the translators' template. An installed pack's texts are its publisher's: they show as written unless a translation has them.
  - The native engine keeps the message's template in the issues cache of a saved project (decision D-13). An issue read from a cache written before protocol 0.22 has none, and shows its message in English until the checks run again.
  - The detail of a finding the engine raises itself, such as a failed integrity check of an opened project or a note from a file's reader, is still the engine's English, a value in the rule's translated sentence. The issues' search matches the English texts, the rule IDs and the columns' names, not a translation's words.
- **A step's description and a recipe's plan carry their templates (protocol 0.23).** A step's preview and the result of applying it have the step's description followed by its template and values (`descriptionText`). A recipe's plan has each step's description and each problem with theirs, in the same order (`stepsText`, `problemsText`), and a recipe column that does not fit has its problem's (`problemText`):
  - A filter's predicate is a part of its description, and each condition is a part of the predicate, so "Pressure > 100 and (well_id = "W-01" or well_id is empty)" translates condition by condition. Conditions are chained with `chainTexts` (`chain_texts`), which puts the same word between each pair, as the English does.
  - A resample's interval and its methods are parts ("month", "months", "mean"), and so is the list of values it aggregates.
  - A filter's label is the user's own words: it is its own template's only value and shows as written.
  - A column's name, a unit, a value compared against, an expression and a coordinate system's code and name are values as written.
  - A plan's refusal of a step keeps the step's error as a part ("Step 2 cannot be applied: …"), with the error's template when it has one. A column whose unit differs from the recipe's has a whole sentence for each way it can differ, including no unit on either side, and the type a column holds is a part, as in an issue's message.
  - The audit log records the description's English, as before, and an export's list of steps is read from the log, so a package reads the same wherever it is opened. A step's entry in Properties shows the description as the log has it; its kind and its name in the project tree are translated.
- **A unit conversion's refusals are whole sentences.** Each reason and each fix a conversion is refused with is one template, such as "{0} is an absolute pressure and {1} is a gauge pressure. Converting between them needs the local atmospheric pressure, which Tracewell does not assume." There is a sentence for each way two units can differ (gauge against absolute pressure, measured against standard conditions, another quantity, other reference conditions) and for whether the registry has another unit to choose, so a translation orders each sentence as its language needs. They used to be put together from English fragments ("a gauge", "already at standard conditions"), which no translation could reorder.
  - A quantity's name ("absolute pressure", "standard volume") is a part, its own template (`quantityText`, `quantity_text`). The translators' template reads the names from the quantity table, which both engines read, as it reads the built-in rule packs.
  - A unit's reference conditions are parts too: "{0} and {1}" with "15 °C" and "101.325 kPa" as written, or "gauge, relative to the local atmospheric pressure".
  - The units, and the list of units to choose from, are values as written.
  - Wherever an engine says what a column holds, the column's type ("number", "date") is a part (`typeWord`, `type_text`), and so is a resample's method: a filter's comparison, a conversion, a calculation, a join's keys, a resample, a chart's axes, a cell's edit and an export's writer.
  - Both engines write the same templates, and the parity suite compares a refused preview's message and fix with their templates.
- **Translators start from a template.** `npm run i18n:template` writes every message in the code to `src/ui-shell/locales/template.json`, the engines' templates included: it reads `` tx`…` `` in the TypeScript code and `tx!(…)` in the Rust code, outside its tests. A test fails when the template is not current, when a message is not in the format, or when a translation drops a placeholder its English has. A translation is that file with its messages filled in, added to `LOCALES` with its name, direction and number locale.
- **Done in parts.**
  - The first part covered the frame: menus and every command's name, the process toolbar, the status bar, the docks and their dialogs, the command palette, the project tree, the reason prompt, About and keyboard shortcuts.
  - The second covered the views: the data grid, import preview, issues, properties, log and jobs, map, export centre, recipes, templates, compare, every dialog, and the start and recovery screens. Their job names, reason prompts and validation messages go through the translation too.
  - The third covered the engines' error messages: every message and fix an engine refuses or fails with, in both engines.
  - The fourth covered a job's phase, a cell's locator, and the reasons a map or an export is refused, with parts kept as parts (protocol 0.21).
  - The fifth covered an issue's title, message, explanation and source, from the rules of the built-in packs (protocol 0.22).
  - The sixth covered a step's description and a recipe's plan (protocol 0.23).
  - The seventh covered a unit conversion's refusals, written as whole sentences, and the names of quantities, types and methods inside the engines' messages. It needed no change to the protocol.
  - What stays in English is evidence rather than messages: how a detection was reached (a column's evidence, such as why a unit is in doubt), a file reader's notes, the details of the findings an engine raises itself, and an export's read-back checks. They show as the engine wrote them.
- **Context, later.** A short English word can need two translations ("Open" as an issue's status and as a command). When a translation needs it, a message can take a context, as gettext's `msgctxt` does; none does yet.

**Consequences.**

- The template holds 4,514 messages, 2,461 of them the engines' (both engines write 1,937 of them, the built-in rule packs' 166 texts, the quantity table's 31 names, the methane technology library's 8 names and notes, the gas components' 28 names with what their data are, what the method and the data of the LNG density are, the names and notes of the emission factors, and the register of calculation methods' 315 texts included; the others belong to work one engine does alone, such as the TypeScript engine's own file readers). The browser tests check them in both editions:
  - in the accented pseudo-language, every message of the frame and of the views' panels is translated, the palette finds a command by its translated name, and the language and the recovery screen follow it after a reload;
  - in the right-to-left one, the docks, menus, splitters and grid are mirrored and their keys follow the eye;
  - the accessibility audit runs again right to left;
  - an engine's refusal of a cell edit shows translated, with the text typed, the column's type and its name as the engine wrote them;
  - after a check run, every issue's title and message is translated, a duplicate key's "well_id and date" as a part of its message, and the issue's explanation and source are translated where its details and properties show;
  - a resample's preview is translated with its interval, its methods and its list of values as parts and the columns' names as written, and once applied its name in the project tree and its kind in Properties are translated;
  - a unit conversion's refusal is translated as whole sentences, with the units and the list of units to choose from as written.
- In a right-to-left language, Tab visits the left dock before the views and the right dock after them, because the splitter group keeps screen order. F6 moves through the regions in reading order.
- Exported files, the PDF report (decision D-25) and the audit log stay in English, so a package reads the same wherever it is opened.

**Rejected.**

- Keys made up for messages (`menu.file.new`). They make the code harder to read and need an English catalog, which is the same text written twice.
- A code for each engine message, with the texts kept in the interface. The interface would hold some 800 texts that only the engines use, written apart from the code that says when they apply, and each engine would still need to send the values.
- Translating in the engines. An engine would need the language and its translations, and an error kept in a job or shown again later would stay in the language of the moment it was written.
- A translation library. The format needed is small, the parser is a few hundred lines with tests, and a library would bring its own message syntax and runtime into the bundle.
- Mirroring the splitter group with CSS while keeping its panes in reading order. The splitter library computes drags and arrow keys in screen terms, so both would move the wrong way.
- Translating the pseudo-languages' names. They are for checking, not for use, and name what they check.

### 3.19 Decision D-30 (slice 5): a dataset is placed at a site and an asset, and the project tree groups by them

**Context.** FR-PRJ-05 asks that a project can be organised by site and asset in the project tree. The tree listed every dataset under Datasets in the order it was imported. A project for a field holds datasets from several wells, meters and facilities, and the user needs to see which belong where. Sites and assets are the user's own labels. Tracewell cannot read them from a file: a column of well names does not say which dataset belongs to which well.

**Decision.**

- **A dataset's place is a decision.** `place_dataset` (protocol 0.19) places a dataset in one of three ways:
  - at a site and, within it, at an asset;
  - at the site itself (asset null);
  - at no site (both null).

  The log records it as `dataset.place`, with the old and new place and a reason, like any other change (FR-AUD-01), and it can be reverted. `DatasetSummary.place` gives `{ site, asset }`, or null.
- **Names, not records.** A site or an asset is just its name, trimmed, of at most 80 UTF-16 code units (`MAX_PLACE_NAME`).
  - A site exists while a dataset is placed at it. There is no separate list of sites to keep, rename or remove.
  - An asset is always at a site, so an asset named without a site is refused.
  - Both engines refuse a missing name, a name that is too long, and a place the dataset already has, with the same messages.
- **Placing changes no data.** No value, check or export changes when a dataset is placed. Both engines apply the entry without running any check again, and it does not supersede a sign-off (decision D-18). Placing is for an Analyst, as other changes to the project are.
- **The tree groups by place.** Under Datasets, the tree shows each site, then its assets, then the datasets at each.
  - A dataset placed at the site itself comes after the site's assets.
  - A dataset at no site stays directly under Datasets, as before.
  - Sites and assets are sorted for the interface's language, numbers by value, so Well 9 comes before Well 10. Names that differ only in case stay apart. Datasets keep their project order.
  - Each site and asset says how many datasets it holds. It opens and closes like any group in the tree, by click or by key.
- **Data › Site and asset…** sets the place. It has a site field and an asset field, each offering the names already in use, and asks for a reason. The Properties panel shows a dataset's place.

**Consequences.**

- The parity suite checks that both engines record, refuse, revert and replay places alike, including a Reviewer's refusal. It also checks that each engine opens the other's project file to the same places. A conformance scenario runs the same steps on every transport of the TypeScript engine. The browser tests place a dataset, walk the tree by keyboard, see the refusal of an asset without a site, and take the dataset off its site again.
- Renaming a site means placing each of its datasets again.
- Exports do not state the place yet.

**Rejected.**

- Sites and assets as records of their own, with IDs, made and removed apart from datasets. That needs a list to keep, decisions to rename and remove, and refusals for a site still in use, all for labels the user only reads in the tree. A name is enough until a site needs data of its own, such as a location or an operator.
- A hierarchy of any depth (field, platform, well, completion). Two levels meet the requirement and keep the tree easy to read. A deeper one can follow when someone needs it.
- Reading the site and asset from the data, such as a well-name column. One dataset can hold many wells, and a column does not say which dataset is which.
- Keeping places in the interface's preferences. Places belong to the project: another user who opens the file sees the same tree, and the log says who placed what and why.

### 3.20 Decision D-31 (slice 5): charts are drawn from the points the engine keeps, four per pixel column

**Context.** FR-MAP-01 asks for a map view linked to the data grid and to charts, and UI-05 asks that charts do not depend on colour. Production and process data are mostly time series: rates, pressures and temperatures per well, by the day, the hour or the minute. A sensor file holds hundreds of thousands of rows per column. A page cannot draw a line through millions of points, and the native engine's data does not fit in the page at all.

**Decision.**

- **The engine gives the points a chart draws.** `getSeries` (protocol 0.20) takes a stage, an x column of type date, date-time or number, 1 to 6 number columns (`SERIES_MAX`), a number of spans (1 to 4,096, `SERIES_BUCKETS_MAX`; 1,000 when not asked) and an optional range `[from, to]`. Dates are milliseconds since 1970 at midnight UTC and date-times are milliseconds, so every x is a number.
  - The rows whose x is in the range, ends included, are the matched rows. They are ordered by x, then by row ID.
  - For each column, the rows with no number are counted as missing. A column with at most four numbers per span keeps them all.
  - A longer column keeps, in each span, its first, least, greatest and last number, each the first in row order among equals. The spans divide the range (or, with none, the x of every row) into equal parts, and a value's span is found by one stated formula in both engines.
  - At one span per pixel column, those four points draw the same line as every point would. Every peak and dip stays, such as a one-minute pressure spike among 20,000 rows.
  - A line breaks before a kept point when a matched row between it and the one before has no number.
  - The answer also gives the rows of the stage, the rows with an x, the rows matched, the least and greatest x of every row with one (in the range or not, so a chart knows how far it can zoom out), whether any column kept fewer points than it has, and whether rows share an x.
  - An x column of another type, no column or more than six, a column named twice, a column that is not a number, a span count out of bounds and a range that is not two finite numbers in order are refused, with the same messages from both engines.
- **Both engines give the same answer, bit for bit.** The TypeScript engine reads the stage's view in one pass. The native engine reads it with one query in row order, and both then apply the same rule.
- **The chart view draws small multiples.** View › Chart shows one panel per column, each with its own value axis, on one shared x axis. There is never a second axis on a panel.
  - Every line is the accent colour, since a panel holds one column and its title names it with its unit. Red, amber and green keep meaning status.
  - Rows that share an x, such as several wells in one file, are drawn as points, not joined.
  - The view asks for about one span per pixel column, rounded up to a multiple of 64.
- **The chart is linked to the other views.** Clicking a point, or Enter at the keyboard cursor, selects that row's cell. The properties panel shows its lineage, and the grid moves to it, now or when it is next opened. A cell selected in the grid, on the map or in the issues register is marked on every panel by a rule and a ring in the text colour. A resampled output's rows are periods, not rows of the file, so they are not linked.
- **A range is chosen without dragging, too.** A drag across a panel, Zoom in and Zoom out, + and − at the cursor, or the From and To fields narrow the range, and Whole range shows every row again. Filter to range… makes the range a filter step (the x column between its ends), previews the rows it keeps, and applies it with a reason. A range chosen on a chart is then in the log like any other filter.
- **The chart reads without sight.** Each panel takes the focus in turn. The arrow keys move a cursor from point to point, Up and Down change panel, Home and End go to the ends, and a live region reads each value with its unit and x. Each panel's image is named with its column, its number of points and its least and greatest values. Values charted, as a table, gives each column's points drawn, missing numbers, least, greatest, first and last. The chart is not mirrored in a right-to-left language, since time runs left to right.

**Consequences.**

- The conformance suite checks the TypeScript engine on every transport. It runs a small file against values worked out by hand, and 400 shuffled rows with repeated and missing x and numbers against a plain statement of the rule, at six span counts and two ranges.
- The parity suite compares both engines on every CSV fixture and two spreadsheets with dates. It also compares a 5,000-row file at eight span counts, edited cells, excluded rows, converted, calculated, filtered and resampled outputs, and 26 refusals.
- The browser tests run on both engines. They chart a file with a gap and move the cursor through it, select a row from the chart and from the grid, type, drag and zoom ranges, and make a filter step. They also chart 20,000 minutes and see each peak kept. The accessibility scan includes the chart in both themes.
- The grid's go-to-row request now waits until the grid has found the row. Before, the grid cleared the request first and so dropped the row it was looking for. A point clicked on the chart, or a place on the map, now moves a grid that is opened later.
- Each request reads the stage again. Nothing is cached or stored, so the chart always matches the stage.
- A column to split by (one line per well) and charts in the PDF report are not built yet.

**Rejected.**

- Sending every row to the page and drawing it with a chart library. The page cannot hold the desktop engine's data, and a library adds code and a licence for what is a few SVG paths per panel.
- Every n-th point, or a mean per span. Both lose the peaks, and a spike is what an analyst looks for.
- Several columns on one panel, told apart by colour, or a second value axis. Colour would carry the meaning, and two scales on one panel invite false comparisons. Small multiples share the x axis and keep each column readable.
- Drawing on a canvas. At most four points per pixel column is few enough for SVG, which keeps the colours in the theme's tokens and the panels in the accessibility tree.

### 3.21 Decision D-32 (slice 3): a GeoTIFF is imported as a table with a row per cell

**Context.** FR-IMP-02 lists GeoTIFF and Cloud Optimized GeoTIFF (COG) among the spatial formats, and the product specification names the rasters methane work delivers: concentration maps from aerial and drone campaigns, and satellite detections. Tracewell holds tables; its checks, edits, lineage, exports and audit work on rows and columns. A raster is a grid of cells, each with one value per band, placed on the earth by an affine transformation. Rasters can be large (a satellite scene holds hundreds of millions of cells), are compressed in several ways and are stored in strips or tiles, with overviews. GDAL reads them all, but it is a large native library that cannot run in the browser edition, and each engine must read a file to the same rows.

**Decision.**

- **A row per cell with data.** Each cell of the image read that holds data in at least one band is one row: `row` and `column` (from 0), the centre of the cell as `longitude` and `latitude` when the GeoKeys say geographic, `easting` and `northing` when they say projected, else `x` and `y`, then a column per band (`band_1`, `band_2`…). A band holding the GDAL_NODATA value, or NaN, is empty, and a cell whose bands are all empty is not imported, so a plume over a clean background imports only the plume. Without a tie point and pixel scale or a model transformation (control points alone are not read) the cells have no coordinates, and each row gives its row and column.
- **The file declares the types and roles.** The row and column are whole numbers and the coordinates numbers; a band is `integer` up to 32 bits and `number` in floating point. 64-bit whole numbers are typed from their values, and one past 2^53 keeps its exact digits. The row and column have the role `id`: together they identify the cell, so they are not measurements and raise no unit warning. Named coordinates take the role of their axis and typed bands are measures. Detection takes these as given (its options `declaredTypes` and `declaredRoles`, with the method `source-format`) and finds null markers and units as usual.
- **Placement by one formula.** The centre of cell (r, c) is the affine image of (c + ½, r + ½) under the tie point and pixel scale, or the model transformation, with the arithmetic in the same order in both engines. A PixelIsPoint file's tie point names a cell's centre. An overview's cells are placed by scaling the full resolution's placement by the ratio of the sizes.
- **Bounded.** An image is read only within 16,777,216 cells, 67,108,864 samples and 65,536 cells a side. The default is the full resolution, else the largest overview within the limits; a file with neither is refused with the fix to cut out the area needed or add overviews (`gdal_translate -srcwin`, `gdaladdo`). A tag holds at most 1,048,576 values and a file at most 256 directories of 4,096 entries. Each chunk is decompressed only to the size it must have, however much its data claims to expand.
- **Locator.** A row's locator is row × 65,536 + column, exact because no side is longer than 65,536 cells. A cell's lineage reads `cell at row 3, column 7, band 2`; the native engine finds its source value by reading the file again up to that cell.
- **CRS from the GeoKeys.** ProjectedCSTypeGeoKey or GeographicTypeGeoKey gives the EPSG code (`geotiff-keys`, `high`). A user-defined system, a model type without a code or damaged keys give `unknown` (`low`), with the reason. The CRS is recorded, never applied: a transformation is a step (decision D-15).
- **Strict about structure.** Tags that hold sizes, offsets, counts or the GeoKey directory must hold whole numbers. A fraction there is refused as a damaged file, not rounded, so the engines cannot read different cells from it.

**Consequences.**

- The parity suite compares both engines on 28 generated GeoTIFFs, covering every compression, predictor, sample format and layout above, BigTIFF and big-endian files, overviews, masks, no-data written as text, NaN, a missing tile and nine refusals. It also compares a chosen overview and a 70,000-cell-wide file read through its overview. For each, it compares the preview, the import, the checks, the rows, statistics, lineage, issues, health and export profiles.
- The fixture library holds `tif_methane_plume_cog_wgs84.tif`, a COG with two floating-point bands, Deflate tiles with the floating-point predictor, an overview, a no-data background and a gap of NaN. The golden tests check its columns, row count, CRS and issues, and both engines read it alike. The browser tests import it in both editions, choose its overview in the preview and run its checks.
- The import preview shows a CRS the file declares once. The GeoPackage reader's CRS was shown twice before.
- Not built yet: JPEG, Zstandard, LERC and the other compressions; band names, scales and units from GDAL's metadata tag; placement by control points; a raster layer on the map, where the rows show as points; and GeoTIFF export.

**Rejected.**

- GDAL, or a JavaScript GeoTIFF library. GDAL cannot run in the browser, and either would read files by its own rules in one engine only. The subset of TIFF that rasters use is small enough to read in both engines and test against each other.
- A row per raster row, or one column holding the grid. Checks, edits and lineage work on cells, so a cell is a row.
- Importing every cell. A methane map is mostly background, and no-data cells would be rows of nothing.
- Rounding a fraction in a structural tag. Two readers may round differently, and such a file is damaged anyway.

### 3.22 Decision D-33 (slice 5): a long job pauses where it reports progress, and holds the project while paused

**Context.** NFR-05 asks that long jobs run in the background with progress, cancel and resume. Imports, check runs, exports, saves and project openings were jobs that could be cancelled but not resumed. A job commits its effect only at its end, so a cancelled job leaves no trace (section 8.2), and every change in the TypeScript engine runs one at a time, behind the job that holds the project. Resuming could mean two things: stopping a job and starting it again later from where it stopped, or holding it where it is and letting it go on. Starting again from a saved point needs the job's partial work written down (rows read, Parquet written, rules run) in a form both engines read alike, and a way to tell whether the file or the project changed meanwhile.

**Decision.**

- **Pause and resume a job that keeps running.** `pauseJob` asks a job to wait at its next pause point and `resumeJob` lets it go on (protocol 0.24). The job keeps what it has done in memory and on disk while it waits, so going on costs nothing, and the result is the same as an unpaused run's: the parity suite and the unit tests compare them.
- **Pause points are where a job reports progress, before it commits.** An import pauses between batches, a check run between rules, an export between its parts, an opening between the log entries it replays, and a save before it records itself in the log; once a save has recorded itself it writes its file without stopping. No job pauses while holding the native engine's lock, so reads go on: the grid, the map, the statistics and the log stay usable.
- **The job says when it has paused.** A job asked to pause is "pausing" in the Jobs panel until it reaches a pause point. Then its outcome is `paused`, with its last progress, and the engine sends `job.paused`; `job.resumed` follows when it goes on. A job that has ended, or is paused, is left as it is; `resumeJob` before the job reaches its pause point takes the pause back.
- **A paused job holds the project.** While a job is paused, or asked to pause, every call that would change the project or start a job (`HELD_WHILE_PAUSED`: a new, opened or saved project, an import, a check run, a decision, a rule-pack, a step, a comparison, a reconciliation, an export, a recipe or a recovery) is refused with `JOB_PAUSED` and the fix to resume or cancel the paused job. Waiting instead would leave the call hanging for as long as the user leaves the job paused, and starting it would change the project under the paused job.
- **Steps, recipe runs, comparisons and reconciliations do not pause.** They are short, and the native engine holds its lock through them (a reconciliation while it reads the rows). Asking to pause one is refused (`INVALID_INPUT`, "A step being applied cannot be paused.") whatever its state, so the answer does not depend on whether it has just ended.
- **Cancel still works.** A paused job that is cancelled ends as cancelled without going on, and leaves no trace.

**Consequences.**

- The Jobs panel has Pause and Resume beside Cancel for an import, a check run, an export, a save or an opening. The state column reads running, pausing, paused, done, failed or cancelled, and the live region says when a job pauses and goes on (WCAG 2.2 4.1.3).
- The parity suite pauses an import and a check run in both engines, compares the refusals of all fifteen held calls, resumes them to the same dataset, summary and issues, cancels a paused import that then adds nothing, and compares the refusal to pause a step. The browser tests pause an import from the Jobs panel in both editions, see a save refused while it is paused, resume it to the end, and cancel a second one while paused.
- A check run's duration includes the time it was paused.
- Not built: a job that survives closing the application. The recovery journal (section 11.2) still brings back the project as it was before the job started.

**Rejected.**

- Starting a job again from a saved point. It needs partial work kept in a form both engines read alike, and a check that nothing changed in between, for no gain over holding the job while the application is open.
- Letting other changes queue behind a paused job, or run beside it. Queued calls would wait without end; a change beside it would make the paused job's result depend on when it was resumed.
- Pausing anywhere. A job paused while holding the native engine's lock would stop every read too, and one paused after committing could leave a half-made change.

### 3.23 Decision D-34 (R1): a technology library of cited values, kept in the project and changed by decisions

**Context.** Tracewell Methane (R1) reconciles a site's methane inventory with measurements. FR-MET-01 asks for a library that holds, for each measurement technology, its detection threshold, quantification uncertainty and temporal coverage, with cited defaults users can edit; the specification gives examples (continuous monitors about 0.2–1.5 kg/h, aerial LiDAR about 1–3 kg/h, satellites about 66–150 kg/h). FR-MET-13 says satellite detections can start an investigation but are not the site-level measurement method where the guidance excludes them. The reconciliation will read these values: a non-detect is bounded by the detection threshold, and a measurement's uncertainty enters the uncertainty of the gap. A value with no source cannot be defended to a verifier, and a value that changes without a trace changes every reconciliation that used it.

**Decision.**

- **One versioned file of cited values, read by both engines.** `src/methane/technologies-2026.1.json` describes four classes of technology: continuous monitoring with fixed point sensors, aerial gas-mapping LiDAR, targeted point-source satellite imagers and wide-area multispectral satellite imagers. Each entry states its platform, its coverage in time (continuous or snapshot), what it sees (single sources or whole sites), its detection threshold as a range of methane rates in kg/h, its quantification uncertainty as plus or minus percent at 95% confidence, whether it counts as a site-level measurement, its references and a note. The TypeScript engine imports the file as text and the native engine includes it (`include_str!`), so both read the same bytes. The file is never edited once released: its version and SHA-256 are given with every project's library, and a change is a new file with a new version.
- **Values from blinded tests, and none where none was published.** The defaults come from single-blind controlled-release tests, not from product claims. Continuous point sensors: 0.5–6.8 kg/h, the 90% detection limits the solutions that reached one achieved (Ilonze et al. 2024; the repeat by Cheptonui, Emerson and Ilonze 2024). Aerial LiDAR: 1–3 kg/h at 90% probability of detection and ±87% (Bell et al. 2022, whose 95% range of single estimates was −64% to +87%, the larger side kept; the US EPA's approval of January 2025 at 1–2 kg/h). Targeted point-source imagers: 100–200 kg/h, from the claimed minimum to the smallest release one quantified (Sherwin et al. 2023 and 2024). Wide-area multispectral imagers: 1,000–3,000 kg/h, their advertised limits, with releases of 1,400 kg/h detected (Sherwin et al. 2023). These differ from the specification's examples. The lower figures there are what the best solution or a targeted tasking reached once, not what a typical solution detects nine times in ten, and a default the user cannot trace to a test would not survive a verifier's question. Where no 95% range was published (continuous sensors and satellites), the uncertainty is left unset rather than guessed; the note says so and asks for the provider's tested value.
- **Satellites are not site-level by default.** Both satellite classes have `siteLevel: false`, because the OGMP 2.0 guidance on uncertainty and reconciliation accepts satellite data as the site-level measurement only where its resolution and detection limit suffice (FR-MET-13). Their detections can still start an investigation, and a user with the evidence can set a technology site-level, with a reason.
- **The project keeps its library, and every change is a decision.** A new project starts with the library's technologies, in its order. The decision `set_technology` (protocol 0.25) adds, replaces or removes one technology by its ID, with a reason, and is logged as `project.technology` with the technology before and after. Both engines check it alike, with the same messages: an ID of 1 to 40 lowercase letters, digits and hyphens that starts and ends with a letter or a digit; a name of up to 80 characters; a known platform, coverage and scale; a threshold whose low and high values are numbers greater than 0, the low not above the high, at most 1,000,000 kg/h; an uncertainty greater than 0 and at most 1000%; up to 8 references of up to 400 characters; a note of up to 1000 characters; and a reference whenever a threshold or an uncertainty is stated. A library holds up to 100 technologies, a technology set as it already is is refused, and only an Analyst may change the library (FR-AUD-03).
- **The library's order is kept.** A built-in technology that was removed and is put back returns to its place in the library's order; added technologies follow the built-in ones in the order they were added. So the list reads the same in both engines however it was edited.
- **A change is reverted while it is the latest for its technology.** Reverting a `project.technology` entry puts the technology back as it was. It is refused when a later change replaced the technology, the rule a cell edit follows.

**Consequences.**

- `ProjectSummary.methane` holds the built-in library (version, SHA-256 and technologies) and the project's technologies. Methane › Technology library… lists them, says where each comes from (the library's value, changed, or added), edits one or adds one, removes one, and puts back a built-in one the project removed (section 15). A Reviewer or a Viewer can read it.
- The log names the technology a change is about and the members it altered.
- The technologies' names and notes are in the translators' template (decision D-29); a name or a note a project changed shows as written. References are citations and stay as published.
- The parity suite compares the starting library, an edit, an addition, a removal and a technology put back, 33 refusals, a blocked and an allowed revert, a Reviewer's refusal, and the saved files of both engines reopened by both. The browser tests, in both editions, change the LiDAR threshold, add a drone technology (refused first for want of a reference), remove a satellite class and put it back in its place, find each change in the log, and reopen the saved project.

**Rejected.**

- The specification's example ranges as defaults, for the reason above.
- A library kept in the application's settings. Two analysts would reconcile the same data differently, and the project file would no longer explain its own results.
- Entries for named products. Performance differs between products and changes with each release; the library describes classes of technology, and a project adds its provider's tested values with their reference.

### 3.24 Decision D-35 (R1): datasets take a methane role, and the hierarchy of sites, assets and sources is worked out from their rows

**Context.** A reconciliation compares an inventory of emission sources with measurements of the same sites, and places both on a map. FR-MET-02 asks for one hierarchy of sites, assets and sources, with conflicts between definitions flagged. The datasets come from different systems: an inventory from the emissions register, locations from the GIS team, results from a survey contractor. Each names sites, assets and sources in its own columns, and they rarely agree at first: a site spelled two ways, a source the survey found that the inventory lacks, an inventory source with no location. A reconciliation run on such data would match the wrong rows or none, and nobody would see why.

**Decision.**

- **A dataset's role is a decision that names its own columns.** The decision `set_methane_role` (protocol 0.26) gives a dataset a role, changes it or takes it away, with a reason, and is logged as `dataset.methane` with the role before and after. `MethaneRole = { kind, site, asset, source, rate, uncertainty, time, hours, technology }` (protocol 0.27; 0.26 had the first four and the technology; decision D-38 adds `wind`, protocol 0.32, and decision D-50 `signal`, protocol 0.48). The kind is an inventory of emission sources, the locations of sites, assets and sources, measurements, or operating data (the hours each site operated, or since decision D-50 the readings that say when its equipment ran). `site`, `asset` and `source` are the columns that name each row's site, asset and source; `rate` the emission rate; `uncertainty` the rate's uncertainty, plus or minus percent at 95% confidence; `time` when a measurement was made, or the day operating hours are for; `hours` the hours a site operated. Each is one of the dataset's column IDs, or null. `technology` is the ID of a technology of the project's library for measurements, and null otherwise. The role names data but changes none of it.
- **The rules come from what each kind is for.** An inventory names a site and a source on every row, and may give each source's rate and its uncertainty. Locations name a site, and have no rate and no time. Measurements may name any of the three levels, or none, and may give a rate, its uncertainty and a time. Operating data name a site and give its operating hours, and may say the day they are for, or in place of hours give a run signal and its times (decision D-50); they name no asset or source and have no rate. An asset is always at a site, and a source is known by its site and its name, so an asset or a source column needs a site column; an uncertainty is the rate's, so it needs a rate column. Measurements need the technology they come from, and no other kind has one. The checks run in that order, then for each column in the order site, asset, source, rate, uncertainty, time, hours.
- **Each column must fit its part.** A column is one of the dataset's working stage, read from the file or made by a step (before protocol 0.48 a step's column was refused; decision D-50 keeps the step instead while a role names what it made), and is chosen once. Sites, assets and sources are named by text or whole numbers. A rate is a number with a unit: a mass per unit of time (kg/s, kg/h, t/d, lb/h), or for an inventory also a mass (kg, t, lb), the emission over the reconciliation's period, which suits an annual register. An uncertainty is a number in percent, or with no unit, read as percent. A time holds dates or date-times. Operating hours are a number with a unit of time, or with no unit, read as hours. Units come from the unit registry, so a column whose unit the user set or corrected (section 3.3) is judged by that unit. A role set as it already is, or taken from a dataset that has none, is refused, and only an Analyst may set one (FR-AUD-03). Both engines check in the same order with the same messages.
- **What a role names cannot change under it.** Changing how a file is read (its encoding, delimiter, decimal separator, header rows, skipped lines, sheet or table) can give other columns, so it is refused while the dataset has a role. A technology measurements come from cannot be removed from the library, and a role's entry is reverted only while it is the dataset's latest role, while its technology is in the library and while the dataset has the columns it named. A column's type or unit can still be changed after a role names it; the reconciliation checks the role's columns again when it runs and says which dataset it cannot use, and why.
- **Older entries read as the role they recorded.** A `dataset.methane` entry written under protocol 0.26 has no rate, uncertainty, time or hours member; replay, revert and the revert's checks read those as null in both engines, so projects saved before 0.27 open unchanged.
- **The hierarchy is worked out when asked, from each dataset's working stage.** `getMethaneHierarchy` (protocol 0.26) reads the rows of every dataset with a role, with edits applied and excluded rows left out, so a correction shows at once and nothing is stored that could fall out of step. A name is the cell's text trimmed, a whole number's canonical text, and nothing for an empty cell. Sites are known by their names; an asset and a source by their site and their names. A source sits under an asset when its rows give it exactly one asset of its site, and at the site itself otherwise. Each site, asset and source states which datasets name it, on how many rows. Lists are in UTF-16 code unit order and datasets in the project's order, so both engines give the same answer; the parity suite compares it member by member.
- **Five kinds of conflict, each with its rows.** In this order: rows that leave empty a name their role needs, or name an asset or a source without its site (`missing-name`); a source whose rows put it under two or more assets of its site (`two-assets`); names at one level, and at one site, that differ only in letter case or runs of spaces (`similar-names`); a site, or an asset or a source of an inventory's site, that locations or measurements name and no inventory does, when the project has an inventory (`not-in-inventory`); and a site, asset or source of an inventory that no locations dataset names, when the project has locations that name that level (`not-located`). Each conflict counts its rows in each dataset and gives the first ten, so the user can open them.
- **Limits keep the answer small.** The tree lists at most 20,000 sites, assets and sources together and says when it stops; at most 500 conflicts are listed, and all are counted.

**Consequences.**

- `DatasetSummary.methaneRole` holds the role. Methane › Dataset role… sets it for the dataset in front. It shows the parts the chosen kind has, offers for each only the columns that fit it, and for a dataset with no role guesses the columns whose names suggest each part: the first column of a mass rate unit for the rate, and the first column of dates for the time. Methane › Sites and sources lists every dataset's role, the conflicts with links to their rows in the grid, and the tree (section 15). The Properties panel states a dataset's role. A Reviewer or a Viewer reads them.
- The log names the role before and after, or the columns a change altered.
- Undo does not reach a role change, as with a dataset's place (decision D-30): the role is set again from the dialog, with a reason.
- The reconciliation (FR-MET-04 to FR-MET-07) matches measurements to inventory rows through these roles and this hierarchy, so its matches can be explained by the same names the user sees here, and reads rates, uncertainties, times and operating hours from the columns the roles name.
- Operating data name sites, so their rows count in the hierarchy like any other: a site only operating data name is flagged as not in the inventory.
- The parity suite gives four datasets their roles in both engines (an inventory with its rates, locations, measurements with their rates and times, and operating data), compares the summaries and the hierarchy, then again after an edit, an exclusion, a role that names sources by a whole-number tag and a step, checks 57 refusals with their messages, a blocked and an allowed revert, a Reviewer's refusal and the saved files reopened, with names that need trimming and names with accents. The browser tests, in both editions, give the roles from the dialog (one refused first for want of a technology), check the summary, the conflicts and the tree, open a conflict's row in the grid, correct it there and see the hierarchy change, find the roles in the log and reopen the saved project.

**Rejected.**

- Names matched loosely, as the same site when they differ only in case or spacing. The project would then decide what the operator's records mean; Tracewell flags the names and the user corrects the data, with a reason, so the record says who decided.
- A hierarchy kept in the project and updated by each change. It would be a second copy of what the rows say, and could disagree with them after a revert or a replay.
- Roles inferred from column names alone. The dialog guesses columns to save typing, but a role is recorded only when the user confirms it.
- A place in the project tree (decision D-30) used as the hierarchy. A dataset's place says where the whole file belongs; the hierarchy comes from what each row names, which is what a reconciliation needs.

### 3.25 Decision D-36 (R1): a reconciliation runs from settings the project records

**Context.** A reconciliation (FR-MET-04 to FR-MET-07) compares each site's inventory with its measurements over a period, and gives every result a range (FR-MET-10). The answer depends on choices beyond the data: the period, the uncertainty of an inventory rate whose row states none (many registers give one figure per source and no uncertainty), and the random draws behind the ranges. If these lived in the application's settings or were typed each time, two people would get different answers from the same project, and a verifier could not reproduce a reported range.

**Decision.**

- **One set of settings per project, set by a decision.** The decision `set_reconciliation` (protocol 0.28) sets them, with a reason, and is logged as `project.reconciliation` with the settings before and after. `ReconciliationSettings = { from, to, inventoryUncertainty, iterations, seed }`. A project starts with none and is held in `ProjectSummary.methane.reconciliation`.
- **The period is whole days in UTC.** `from` and `to` are the first and the last day, both as YYYY-MM-DD; the period starts at midnight UTC on the first and ends at midnight UTC after the last, so it has 24 hours for each day and no daylight saving. A day counts from the proleptic Gregorian calendar in both engines (H. Hinnant's algorithm), so the years 0 to 99 are not read as 1900 to 1999. A period ends on or after its first day and lasts at most 3,660 days, ten years.
- **The draws are part of the record.** `inventoryUncertainty` is plus or minus percent at 95% confidence, greater than 0 and at most 1,000; `iterations` is a whole number of Monte Carlo draws from 100 to 100,000; `seed` is a whole number from 0 to 4,294,967,295, a 32-bit seed. The same settings and data give the same ranges in either engine.
- **Draws that are the same in both engines.** The draws are written twice, `src/methane/montecarlo.ts` and `montecarlo.rs`, the same operations in the same order, from 32-bit integer operations, IEEE 754 arithmetic and the exact logarithm and exponential of decision D-15's arithmetic. The generator is xoshiro128** (Blackman and Vigna, 2018: 128 bits of state, a period of 2^128 − 1). A stream is seeded from the seed and a key, such as a site's name (its UTF-16 code units through FNV-1a, mixed with the seed by MurmurHash3's 32-bit finaliser, and eight outputs discarded), so a site's draws depend on the seed, its name and its own data only, not on the other sites. A uniform draw is (x + ½) / 2^32, strictly between 0 and 1; a normal draw comes from Marsaglia's polar method, which needs a logarithm and a square root but no sine; a rate of mean m whose uncertainty is ±u% at 95% confidence is drawn as a lognormal of the same mean and a standard deviation of m·u/196 (σ² = ln(1 + (u/196)²)), so a draw is never negative; a rate with no uncertainty is drawn as itself. A range is the 2.5 and 97.5 percentiles of the sorted draws, interpolated between neighbours (type 7, the default of R and NumPy).
- **The rules and messages are the same in both engines.** In this order: the settings are an object; they have all five members and no other (the missing and the unknown named, in order); each day is a date; the period ends after it starts and is not too long; then the uncertainty, the draws and the seed. Settings set as they already are are refused, and only an Analyst may set them (FR-AUD-03).
- **A change is reverted while it is the latest.** Reverting a `project.reconciliation` entry puts the settings back as they were, or takes them away if it set the first. It is refused when a later change replaced the settings, the rule a cell edit follows.
- **A reconciliation is a job that records nothing.** `reconcile` (protocol 0.29) starts a job of kind `reconcile` whose result is a `Reconciliation`. It reads the settings and the datasets as they are when it starts, and changes and logs nothing, so a Reviewer or a Viewer may run it. A project without settings is refused at once, with the fix to set them; a run whose rows times draws exceed 50,000,000 is refused before it draws, with the fix to set fewer draws or a shorter period, so a run takes seconds. It can be cancelled but not paused, and is held while another job is paused, like a comparison (decision D-33). The arithmetic is written twice, `src/methane/reconcile.ts` and `reconcile.rs`, the same operations in the same order, so both engines give the same bits.
- **The rows are the working rows of each dataset with a role.** The datasets are read in the project's order, from their working stage (edits applied, excluded rows left out); locations are not read. A dataset is not used, and says why, when its role names a column it no longer has, when its measurements' technology is not in the library, when an inventory has no rate column, measurements no rate or time column, or measurements no site column in a project without attribution settings (decision D-38), or when a column's unit does not convert: an inventory's rates to kg/h, or its emissions over the period, a mass, to kg divided by the period's hours; measured rates to kg/h; operating hours to hours, a column with no unit being read in hours. A dataset with a run signal (decision D-50) is not used either when the type or the unit of its readings' column no longer fits what the role says of them.
- **Each row is counted or left out for a reason.** A row that names no site is left out, unless it is a measurement attributed to a site (decision D-38). Measurements, and operating data with a time column, count on the days of the period only: a row with no time, or a time outside the period, is left out. An inventory row with no rate, and any rate below zero, not a number or above 1,000,000,000 kg/h (a thousand times any release yet measured, so a mistake in the data) is left out, as are operating hours below zero or above the period's. A run signal's reading is left out when it names no equipment though the role has a column for it, when it lies outside the period and does not hold into it, and when another reading of the same equipment at the same time holds in its place (decision D-50). The result counts each dataset's rows, those counted and those left out by reason, so no row goes unexplained (FR-MET-10).
- **A row's uncertainty is the one it states, if it can be.** A stated uncertainty counts when it is a number from 0 to 1,000 (± percent at 95% confidence). Otherwise an inventory row takes the settings' and a measurement its technology's, and the result counts the rows that did so, those whose stated value could not be used, and the measurements whose technology states none, which are drawn as themselves.
- **A non-detect is below the threshold, never zero (FR-MET-06).** A measurement with an empty or zero rate is a non-detect: half its technology's detection threshold (the high value) in the value, and a uniform draw between zero and the threshold in the draws. A non-detect by a technology that states no threshold is left out.
- **Visits on the same basis as the inventory (FR-MET-04, FR-MET-05).** A site-level technology's rows of a site on one UTC day of one dataset are a visit. A visit's rate is the sum of its groups' means: a source-level technology's rows are grouped by the source they name (a row that names none is a group of its own), and a whole-site technology's rows are one group, so a site is not counted twice on a day. A site's measured rate is the mean of its visits' rates times its operating share: its operating hours in the period over the period's hours, at most 1, when operating data give it any, and 1 otherwise. Its operating hours are those its rows of hours give and the time its run signals say any of its equipment ran (decision D-50).
- **Screening is counted, not reconciled (FR-MET-13).** Rows by a technology that is not a site-level measurement, such as a satellite's, are counted, and a site's detections in the period are shown beside its result, but they give it no rate.
- **The ranges (FR-MET-07).** A site's inventory is the sum of its rows' rates; each of its draws adds a lognormal draw of every row from the site's inventory stream (the key `inventory:` and the site's name). Each measured draw takes as many visits as the site has, chosen at random with replacement (a bootstrap) from its measurements stream, every detection drawn from its uncertainty and every non-detect between zero and its threshold, so the range holds the variation between visits as well as each rate's own. The gap is measured minus inventory and the ratio measured over inventory (when the inventory is above zero), draw by draw. A gap whose range is above zero is measured higher, one below zero measured lower, and any other agrees within the range. The totals add the compared sites, draw by draw.
- **The assumptions' effect is shown (FR-MET-05).** A compared site's measured rate is also given with its non-detects at zero and at their threshold, and, when operating data give it hours, as if it had operated all the period; the totals add them.
- **The sites in one order.** A site is the name its rows give it, without the spaces around it, as in Methane › Sites and sources (decision D-35), and the sites are listed in the order of their UTF-16 code units, which both engines sort alike. A site is compared when it has an inventory and site-level measurements, not measured or not in the inventory when it has only one of them, and screening only when it has only screening detections; a site named only by operating data or by screening non-detects is not listed.
- **The gaps in a chart (FR-MET-08).** The view draws the compared sites in two plots side by side: the inventory and the measured rate on one scale from zero, and the gap on its own scale, which always holds zero and draws its line. Each result is a mark at its value on a line across its 95% range: the inventory a square and the measured rate a circle, so they are told apart without colour, in two colours (`--tw-series-1`, `--tw-series-2`) that the common colour-vision deficiencies tell apart and that keep 3:1 against the surface in each theme, and the gap in the text colour. The sites are ranked by gap, the one measured most above its inventory first. At most 30 are drawn, those whose gaps are largest either way, ties in the sites' order, and the chart says how many of how many; the sites' table lists them all and is the chart's table view. The chart is one stop of the keyboard: Up and Down, Home and End move from site to site, and a line under the chart reads out the site's three results and whether they agree, as pointing at a site does. Which sites, their order and the scales are worked out apart from the drawing (`src/ui-views/reconcile-chart.ts`) and tested on their own.
- **The rows behind a site (FR-MET-08).** `getReconciliationSite` (protocol 0.30) gives the rows behind one site: the inventory rows counted, each with its source, its rate in kg/h, the uncertainty drawn and why it was assumed; the visits, by dataset in the project's order and then by day, each with its rate and the groups that rate adds up (a source's rows, all of a whole-site technology's, or a row naming no source), each group's rate, rows and non-detects; the screening detections; each dataset's operating hours; what its run signals say of each piece of equipment (decision D-50, protocol 0.48); and the rows that name the site, or are attributed to it (decision D-38), but were left out, by dataset and reason. It is not another reading: the engine reads the rows as a reconciliation does and keeps that site's as it goes, so the two cannot disagree, and a visit's rate is worked out with the same operations as the reconciliation's mean. It reads the rows as they are when asked, records nothing and any role may ask. A site no row names has no rows; a name is matched as the datasets give it, without the spaces around it. So that one site cannot make an answer of millions of rows, the lists give their first 1,000 items with their counts, and a group, a dataset's operating hours and its rows left out give their first 10 row IDs with how many rows there are. The view shows them below the sites when a site's name in the table, or its row in the chart, is picked, and moves the focus to them; each row number opens the row in its dataset's grid at the cell the reconciliation read, or the one that left the row out. When the project has changed since the reconciliation, they say they are the rows as they are now.

**Consequences.**

- Methane › Reconciliation settings… shows the settings and changes them with a reason (section 15). A project without settings is offered the last whole calendar year, an uncertainty of 30%, 10,000 draws and the seed 1. A Reviewer or a Viewer reads them.
- Methane › Reconcile runs a reconciliation and shows it (section 15): the totals, a chart of the gaps, the sites and the rows behind any one of them, the measured rates under the other assumptions and what was made of each dataset's rows. The result lasts for the session; a change to the project afterwards is marked until it is run again. The investigation log (FR-MET-09, decision D-37) builds on it.
- The log names the period when settings are first set, and the settings a change altered after that.
- Undo does not reach a settings change, as with a methane role (decision D-35): the settings are set again from the dialog, with a reason.
- The parity suite sets and changes the settings in both engines, checks 20 refusals with their messages, a blocked and an allowed revert and a Reviewer's refusal, and has each engine's saved file reopened by both.
- `src/methane/__fixtures__/montecarlo-vectors.json` holds the exact bits of nine streams' first outputs, uniform, normal, chosen and lognormal draws (keys with accents and a character outside the Basic Multilingual Plane among them), of spreads and percentiles, and the SHA-256 of 20,000 lognormal draws with their mean and range; the TypeScript tests and the native engine's tests both reproduce every bit. The generator also reproduces the reference implementation's first outputs, and the TypeScript tests check that normal draws have a mean of 0 and a variance of 1, and that lognormal draws keep their mean and standard deviation and fall in their theoretical 95% range. The browser tests, in both editions, are offered the last calendar year, are refused too few draws with the engine's words, set and change the settings, find both entries in the log and reopen the saved project.
- The parity suite reconciles eight datasets in both engines and compares every bit of the result: an inventory in kg/h and one in tonnes, an aerial survey, 600 readings of a continuous monitor, satellite detections in t/d, a handheld technology of the project's with no threshold and no uncertainty, operating data, and measurements with no time column, which are not used. Sites differ only by characters outside the Basic Multilingual Plane and by full-width letters. It compares another seed, an edit and an excluded row, a Reviewer's run, a unit changed so that a dataset is no longer used, and the refusal of too many draws. The TypeScript tests work out small cases by hand (a site's value, its non-detects, the operating share, the sensitivity), check that a site's draws do not depend on the other sites, cancel a run of 200 sites and refuse to pause it. The browser tests, in both editions, set three roles and the settings, reconcile, check every value worked out by hand from the rows, see a change marked and reconcile again; the accessibility test checks the view with a result. It also reads every site's rows in both engines, and a site no row names and a name with spaces around it, and holds each site's rows to its counts and its measured rate, to the bit.

**Rejected.**

- Settings kept with the application, or asked for at each run. The project file would no longer explain its own results.
- Periods in local time. A site's day would then depend on a time zone and its daylight saving rules, which both engines would have to hold the same; whole UTC days need neither, and a measurement's time is already stored in UTC.
- A seed taken from the clock. Every run would give other ranges, and a verifier could not check a reported one.
- A non-detect counted as zero, or left out. Either makes the measured rate lower than the measurements allow (FR-MET-06); the sensitivity table shows what zero would give.
- The visits averaged as rows, or every row a visit. A survey that reports a site's sources row by row would then count a busy site once per source; a visit is what a measurement campaign samples.
- Saving the result in the project. It follows from the settings and the rows, which the project holds, so it is worked out again; the outputs of FR-MET-12 will record what they report.
- Each platform's random numbers (`Math.random`, a Rust crate) and mathematics library. `Math.random` cannot be seeded, and two implementations give different draws, so the engines' ranges would differ.
- The rates and the gaps on one plot, against two axes. A gap can be below zero where a rate cannot, and two axes on one plot invite reading one series against the other's scale; two plots, each with its own, are read alone.
- A logarithmic scale for the rates. It would spread the small sites out, but a gap can be zero or below it, and lengths on such a scale are misread; the read-out line and the table give every value.

### 3.26 Decision D-37 (R1): an investigation explains a site's gap and adjusts its inventory

**Context.** FR-MET-09 asks that each significant gap of a reconciliation get a recorded explanation and the adjustment that follows from it. A gap is significant when its 95% range lies above or below zero (decision D-36); a site that emits but is not in the inventory, or that screening detected (FR-MET-13), calls for a look too. What an investigation finds changes the inventory: a source the register lacks adds a rate, a factor that was wrong takes some away. A verifier must see what was found, by whom and why the reported inventory differs from the register, and a change of mind must leave a trace.

**Decision.**

- **One investigation per site, set by a decision.** `Investigation = { site, cause, explanation, adjustment, uncertainty }`: the site as the datasets name it, without the spaces around it (at most 200 UTF-16 code units); the cause, one of `missing-source` (a source the inventory lacks), `inventory-rate` (an inventory rate or factor that is wrong), `intermittent` (an intermittent or abnormal event), `measurement` (a measurement that is wrong or not representative), `attribution` (emissions attributed to the wrong site) and `other`; what was found, in the investigator's words (1 to 1,000 UTF-16 code units without the spaces around it); the adjustment, a rate in kg/h added to the site's inventory, below zero to lower it and 0 for none, from −1,000,000,000 to 1,000,000,000; and its uncertainty, plus or minus percent at 95% confidence (above 0 and at most 1,000), or null when it states none. The decision `set_investigation` (protocol 0.31) records a site's investigation, changes it or, given null, removes it, with a reason, and is logged as `project.investigation` with the investigation before and after. A project holds at most 1,000, in the order of their sites' UTF-16 code units, in `ProjectSummary.methane.investigations`.
- **The same rules and messages in both engines.** In this order: the reason; the site is text of 1 to 200 characters; a removal needs an investigation recorded; the investigation is an object with the five members and no other (the missing and the unknown named, in order); its site is text, not empty and not too long; the cause is one of the six; the explanation is text, not empty and not too long; the adjustment is a number in range; the uncertainty is null or a percentage in range; and an adjustment of 0 states no uncertainty. Then the investigation must be of the site it is recorded for, a new one needs room, and one recorded as it already is is refused. Only an Analyst records investigations (FR-AUD-03). The texts are recorded without the spaces around them, and −0 as 0 (`src/model/reconciliation.ts`, `reconcile.rs`).
- **A change is reverted while it is the latest.** Reverting a `project.investigation` entry puts the site's investigation back as it was, or removes it, and is refused when a later change replaced it, the rule a cell edit follows; reverting a removal needs room for the investigation again.
- **Which sites call for one (FR-MET-09, FR-MET-13).** A site calls for an investigation when the 95% range of its gap lies above zero (measured higher) or below it (measured lower), when it is measured but not in the inventory and at least one of its measurements is a detection, and when screening detected it. The engines give the results and the model works out the reasons (`investigationTriggers`), so both editions list the same sites.
- **An adjustment is drawn as a row is.** A reconciliation adds each listed site's adjustment to its inventory, draw by draw: an adjustment with an uncertainty is drawn as a lognormal of its size from its own stream (the key `adjustment:` and the site's name), with the adjustment's sign, and one without is drawn as itself. The site keeps its results as reconciled and gains `adjusted = { adjustment, uncertainty, inventory, gap, ratio, agreement }`: the inventory with the adjustment, a site not in the inventory taking the adjustment alone; and, when the site was measured, the gap and the agreement against it, with the ratio when the adjusted inventory is above zero in its value and in every draw. An investigation that adjusts nothing, or of a site the reconciliation does not list, gives none. Each adjustment counts as a row towards the limit of 50,000,000 rows times draws, and in `draws`. Both engines do the same operations in the same order, so the adjusted results are the same bits.
- **The totals before and after.** The totals stay those of the sites as reconciled. When an adjustment reaches a site that was measured, `adjustedTotals = { sites, inventory, measured, gap, ratio, agreement }` adds, draw by draw, the sites compared after the adjustments: the compared sites, each with its adjustment if any, and the sites measured but not in the inventory that an adjustment gives one. The record so shows the register's figures and the investigated ones side by side, and the difference between them is what the investigations explain.
- **The record is the project's; the result is worked out again.** The investigations are saved with the project and replayed when it opens. The adjusted results, as the rest of a reconciliation, follow from them and the rows.

**Consequences.**

- Methane › Reconcile lists the sites that call for an investigation, why, and how many are explained; each investigation's cause, what was found and its adjustment; and the site's gap and agreement after it (section 15). The totals after the adjustments follow those as reconciled, and a site's rows begin with its investigation. An Analyst records, changes and removes an investigation from the list or from a site's rows, with a reason; the reconciliation is then marked as not including the change until it is run again.
- The log names the site, and whether its investigation was recorded or removed, or what a change altered.
- Undo does not reach an investigation, as with the settings: it is changed or removed in its dialog, with a reason.
- The parity suite records, changes and removes investigations in both engines, of sites with accents, full-width letters and characters outside the Basic Multilingual Plane, kept in UTF-16 order; checks 24 refusals with their messages, a revert blocked by a later change and one allowed, a Reviewer's refusal and the 1,001st investigation; and has each engine's saved file reopened by both. It reconciles the eight datasets of decision D-36 with six investigations and compares every bit: the sites and totals as reconciled do not change, and four adjustments are drawn, none for an adjustment of 0 or a site no row names.
- The TypeScript and native tests work out adjusted sites and totals by hand, and check that an uncertain adjustment keeps its sign and draws from its own stream, and that both engines refuse in the same order and words. The browser tests, in both editions, record the investigations of two sites, one refused an uncertainty of 0 with the engine's words; reconcile again and check the sites and the totals after the adjustments, worked out by hand; see an investigation in a site's rows; remove one; find each entry in the log; and reopen the saved project. The accessibility test checks the dialog and the list.

**Rejected.**

- An adjustment that edits the inventory's rows. The register would no longer say what the operator reported, and a verifier needs the reported figure beside the one investigated.
- Investigations kept with a reconciliation's result. The result is worked out again from the project (decision D-36); an investigation is part of the project's record, as a cell edit is.
- Several investigations per site. A site's gap has one explanation at a time: a later finding changes it, and the log keeps every earlier one.
- An adjustment per source. The reconciliation compares sites (FR-MET-04); a source-level finding is written in the explanation and its rate added to the site.
- A cause suggested from why the site calls for an investigation. A measured rate above the inventory may come from a missing source, a wrong factor, an abnormal event or a bad measurement; only the investigation can tell, so the dialog offers none until one is chosen.
- A cause in free text. Six causes are what the reports of FR-MET-12 can count; the explanation holds the rest.

### 3.27 Decision D-38 (R1): a measurement that names no site is attributed by its position and the wind

**Context.** FR-MET-03 asks that a plume detected by an aircraft, a drone or a satellite be attributed to the equipment that most likely emitted it, and that a plume with more than one likely source be flagged, not forced onto one. Such a measurement says where the plume was seen, not which site, asset or source it came from, so its rate cannot count towards a site's measured rate (decision D-36) until it is known whose it is. The locations datasets (decision D-35) place the sites, assets and sources; a plume is carried downwind of its source, so the direction the wind blew from narrows the candidates. How far to look and how much to trust the wind are judgements: a verifier must see which a project used, and get the same answer from them.

**Decision.**

- **A measurement can give the wind.** A measurements role may name a wind direction column, `wind` (protocol 0.32): the direction the wind blew from, in degrees clockwise from true north, as weather observations give it. The unit registry has no unit of angle, so the column must hold numbers and have no unit (a wind speed in m/s is refused); only measurements have one, and it is checked after the operating hours, with the same messages in both engines. A `dataset.methane` entry written before 0.32 has no wind member and reads as having none, so older projects open unchanged.
- **One set of settings per project, set by a decision.** `AttributionSettings = { radius, near, windTolerance }`: the radius, in metres, within which a site, asset or source is a candidate for a measurement (above 0 and at most 50,000); the near distance, in metres, within which a candidate counts whatever the wind (from 0 to the radius); and the wind tolerance, in degrees, how far either side of the direction the wind blew from a farther candidate may lie (above 0 and at most 90, so a candidate downwind of the plume never counts). The decision `set_attribution` (protocol 0.32) sets them, with a reason, and is logged as `project.attribution` with the settings before and after. A project starts with none, held in `ProjectSummary.methane.attribution`.
- **The rules and messages are the same in both engines.** In this order: the settings are an object; they have all three members and no other (the missing and the unknown named, in order); the radius; the near distance; the near distance is not greater than the radius; the wind tolerance. Settings set as they already are are refused, and only an Analyst may set them (FR-AUD-03) (`src/model/attribution.ts`, `attribution.rs`).
- **A change is reverted while it is the latest.** Reverting a `project.attribution` entry puts the settings back as they were, or takes them away if it set the first. It is refused when a later change replaced the settings, the rule a cell edit follows.
- **An attribution is a job that records nothing.** `attribute` (protocol 0.33) starts a job of kind `attribute` whose result is an `Attribution`. It reads the settings and the datasets as they are when it starts, and changes and logs nothing, so a Reviewer or a Viewer may run it. A project without settings is refused at once, with the fix to set them. It reports its progress every 1,024 rows of measurements, where a cancel gets through; it cannot be paused, and is held while another job is paused, like a reconciliation (decision D-36). The native engine reads the rows while it holds the project and attributes them after, so a cancel is not kept waiting.
- **The rows are the working rows, placed as the map places them.** The datasets with a locations or a measurements role are read in the project's order, from their working stage (edits applied, excluded rows left out), rows in row order, in WGS 84 longitude and latitude as the map places them (section 7.6). A dataset is not read, and says why, when its role names a column it no longer fits; one whose rows the map cannot place says why too, and none of its rows has a position.
- **A place is a locations row's whole geometry.** A locations row places what it names when it names a site and has a position: its source when it names one, else its asset when it names one, else its site. A row that names no site, or has no position, places nothing and is counted. The place is the row's geometry whole: points, lines such as a pipeline, areas such as a pad's boundary, and every member of a collection. Each site, asset or source is one candidate however many rows place it, at the nearest of those rows (of equally near rows, the first).
- **A measurement is attributed by its point.** A measurements row that names a site is counted and left as it is. One that names none is attributed by its point: a point's own position, else the centre of its geometry's box; with no position it is not placed, and is counted. A wind direction that is not a number from 0 to 360 is read as none, and counted.
- **Distances on the plane tangent to the ellipsoid.** Each measurement is worked out on the plane tangent to the WGS 84 ellipsoid at its point, a degree of longitude and one of latitude scaled by the ellipsoid's radii of curvature there. It needs only the sine, cosine and arctangent both engines compute to the same bits (decision D-15). Against the distance on the ellipsoid (Vincenty's method), in the worst direction, it is within a centimetre at 200 m, 1.2 m at 5 km and 0.24% at 50 km at 57° N (2.1 m and 0.42% at 70° N), and its bearings are within 0.04° at 5 km (0.07° at 70° N); the register of calculation methods holds these as reference cases (decision D-42). A place's distance is to its nearest point: a point itself, the nearest point of a line's segments, or the measurement's own point, 0 m away, inside an area, by the even-odd rule, so a hole is outside. A line or an area is moved by whole turns of longitude as one, so it keeps its shape across the antimeridian; its segments run straight in longitude and latitude, as the map draws them. The bearing to the nearest point is in degrees clockwise from true north; at 0 m there is none.
- **The wind rules candidates out; what is left decides.** Every site, asset or source within the radius is a candidate. It counts within the near distance whatever the wind; beyond it, when the measurement gives no wind, or when its bearing is within the wind tolerance of the direction the wind blew from, upwind of the plume. The measurement is attributed to the deepest site, asset or source every counted candidate shares: a source when they all are that source, an asset when they are its sources, else the site. It is ambiguous when they are at two or more sites, and unattributed when none counts. An ambiguous measurement is flagged with its candidates, never given to the nearest (FR-MET-03).
- **What an attribution gives.** The datasets read, each with its rows counted: the places, the rows naming no site and those with no position; the rows naming a site, and the others by what became of them, with the wind directions read as none. The counts over every measurement naming no site. The first 10,000 of those rows, each with its status, what it was attributed to, the wind read, its point and its 10 nearest candidates, by distance and then by the site's, the asset's and the source's names in UTF-16 order: each candidate's locations row, distance, bearing, angle off the wind, why it counts or not, and its nearest point.
- **A reconciliation counts what is attributed (protocol 0.34).** With attribution settings, a reconciliation (decision D-36) attributes each measurement that names no site as an attribution would, by the same rules from the same places, which it reads before any dataset. One attributed to a site is then read as if it named that site and, for a technology that names sources, the source it was attributed to, if it was attributed to one (else it is a group of its own); its time and rate are checked as any row's are, so one left out after that is among its site's rows left out. One that is ambiguous, unattributed or not placed is left out for that reason, so no ambiguous plume counts at a site (FR-MET-03). The result's `attribution` gives the settings and how many sites, assets and sources the locations place, or is null without settings, when a measurement that names no site is left out as before. Each dataset counts the rows attributed among its notes, a visit's group counts its rows attributed, and a screening detection says whether it was attributed. Measurements with no site column are read when the project has settings, every row then attributed.
- **Both engines, to the bit.** The arithmetic is written twice, `src/methane/attribution.ts` and `attribution.rs`, the same operations in the same order, and the rows are read by the same rules (`src/engine/attribution.ts`). A latitude band index finds the places a measurement could be near; it leaves out only places whose every point is farther than the radius, with a margin, so the exact distance always decides and the index changes no answer.

**Consequences.**

- Methane › Attribution settings… shows the settings and changes them with a reason (section 15). A project without settings is offered a radius of 200 m, a near distance of 50 m and a wind tolerance of 45°. A Reviewer or a Viewer reads them.
- Methane › Dataset role… offers measurements a wind direction column, any column of numbers with no unit, and fills in one whose name speaks of a direction.
- The log names the radius when settings are first set, and the settings a change altered after that; a role change names the wind direction column when it altered it.
- Undo does not reach a settings change, as with the reconciliation's settings (decision D-36): they are set again from the dialog, with a reason.
- Methane › Attribute runs an attribution and shows it (section 15): a summary; a map of the equipment, the measurements by what became of them and a line to each candidate; a measurement's candidates, picked on the map or in the list; the measurements listed by status; and what became of each dataset's rows. The result lasts for the session; a change to the project afterwards is marked until it is run again.
- Methane › Reconcile counts a measurement attributed to a site at that site, gives the settings it attributed by, and leaves out the others saying why; a site's rows say which were attributed (section 15). Without settings, it says that they would attribute the measurements it left out for naming no site.
- The parity suite sets the settings in both engines from members in another order, changes them, checks 18 refusals, a blocked and an allowed revert and a Reviewer's refusal, and has each engine's saved file reopened by both. Its role test refuses a wind direction column for locations, of text, of date-times, with a unit, chosen twice and not a column ID, and saves and reopens a survey's wind column. The TypeScript and native tests check that both engines refuse settings in the same order and words. The parity suite attributes in both engines and compares every bit of the result: equipment by latitude and longitude, two sites at the same point whose names sort differently in UTF-16 and UTF-8, a pad's boundary with a hole, a pipeline, wells as one source, an area of two parts one of whose rings is not closed, a platform and its flowline across the antimeridian, a trunk line across thirty degrees of latitude, rows with no site or no position, winds from every direction and out of range, 1,500 generated plumes, and grid coordinates placed once their system is set; it also checks a Reviewer's run, a wind column read as text, which leaves its dataset unread, and the refusal without settings. Both engines' tests work out the tangent plane's lengths of a degree, distances to points, segments and areas (a hole and an unclosed ring included) and across the antimeridian, bearings, the candidates' order and every status by hand, and check that the index finds what a search of every place finds. The TypeScript tests also list the first 10,000 rows of 10,001, cancel a run and refuse to pause it. The browser tests, in both editions, are offered the usual settings; are refused a near distance beyond the radius, and one that is not a number, with the engine's words; set and change the settings; give measurements a wind direction column, offered only columns of numbers with no unit and the one named for it filled in, and take it away; find the entries in the log; and reopen the saved project. They then attribute eight plumes that name no site, and one that does, to three sources at two sites, and check what was worked out by hand: the summary; the map's measurements, equipment and lines; every row of the list and the filter by status; a plume's candidates picked in the list, with their distances, bearings and angles off the wind; an ambiguous plume, flagged with both sites; a plume picked on the map, where the list moved it; a row with no position; what became of each dataset's rows; and a smaller radius, marked until attributed again, with nothing logged. The view's unit tests check the map's points and lines (across the antimeridian too), the plane's lengths of a degree, the circles and the sector upwind, the boxes the map fits, the theme's colours and the square of equipment. The accessibility test checks the dialog, the view with a result and a measurement's candidates. The parity suite also reconciles measurements that name no site in both engines and compares every bit: 609 generated plumes, a satellite's detections, a dataset of grid coordinates whose rows have no position, and sites whose names differ only in the spaces round them or in letters that sort differently in UTF-16 and UTF-8; before the settings are set, after, with narrower ones and after an edit, and a Reviewer's run; and it checks that the rows are attributed as the attribution job attributes them. The TypeScript tests work out by hand the plumes counted at two sites, the others left out as ambiguous, unattributed and not placed, the groups of a visit, a satellite's detections attributed, and an attributed row moved out of the period, left out at its site. The browser tests reconcile the plumes in both editions: without settings, left out with the settings named, and with them, counted where attributed, the others left out saying why, and a site's rows saying which were attributed.

**Rejected.**

- A unit of angle added to the registry for the wind. Nothing else needs one, and weather data give degrees; a column with no unit is read in degrees, as one of operating hours is read in hours.
- The direction the wind blew towards. Weather observations and reanalyses give the direction it blew from; the dialog says which is read.
- Settings fixed in the code. Survey contractors differ in how well they place a plume, and a day's wind in how steady it was; a verifier must see the radius and the tolerance a project used.
- A wind tolerance above 90°. A candidate more than 90° either side of the direction the wind blew from lies downwind of the plume, where its gas could not have been carried.
- Distances along the ellipsoid, by Vincenty's or Karney's method. A segment's nearest point would need its own iteration, and both engines would have to iterate alike to agree to the bit; within 5 km, where most plumes are placed, the plane is within 1.2 m of them at 57° N and 2.1 m at 70° N, far closer than a plume's position is known.
- The nearest candidate, whatever else is near. A plume between two sites would be given to one of them, which FR-MET-03 forbids; it is ambiguous instead.
- Colour alone for what became of a measurement on the map. A disc, a ring and a ring round a dot tell the statuses apart for anyone who cannot tell the status colours apart (WCAG 2.2 1.4.1), and the list says them in words.
- The circles and the sector drawn on a sphere. They are drawn on the plane the engine decides on, so a candidate drawn inside them is one the engine found inside them.
- Every measurement listed at once. Up to 10,000 are listed; a page of 100 keeps the view quick, and the filter finds the ambiguous ones.
- Weighing the candidates by a dispersion model, such as a Gaussian plume. It needs the wind's speed, the air's stability and each source's height, which surveys rarely give, and its weights would look more certain than the data are; the settings are judgements a verifier can read.
- A measurement's point taken as its geometry's nearest point to each candidate. A plume's outline is where gas was seen, not where it came from; its centre is the one point that does not depend on the candidate.

### 3.28 Decision D-39 (R1): coverage rules in rule-packs check a reconciliation's sites

**Context.** FR-MET-11 asks for coverage checks against OGMP expectations, configured in a rule-pack and verified against the current guidance; FR-RUL-05 asks for an OGMP 2.0 pack among the first. The OGMP 2.0 guidance on uncertainty and reconciliation (the U&R guidance: the final draft for the Steering Committee of 28 March 2022, approved) sets no fixed number of sites to measure. It asks that the frequency of Level 5 measurement be risk-based and assessed at least annually; makes sites whose site-level measurement and source-level inventory differ widely candidates for analysis that can lead to more frequent follow-up measurement; warns that with few measurements one result weighs too much, and that emissions are skewed, so a small sample tends to read low; and gives, in its Matrix 1, a starting share of a population of similar sites to sample by the population's size, the sites' complexity and their materiality. It accepts satellite data as a site-level measurement only where their resolution and detection limit suffice, and the OGMP 2.0 Technical Clarification on site-level technology (approved February 2026) asks for a detection threshold appropriate to the type of facility. A check run looks at one dataset's rows (section 8.3), while coverage is about the sites a reconciliation reads across datasets (decision D-36), so no check primitive could say it. A company or a regulator may expect more than OGMP's starting point, and a verifier must see which expectations were checked.

**Decision.**

- **Four coverage primitives join the closed set.** `site_sampling { minimums }`, `site_follow_up { minVisits }`, `site_threshold` and `site_screening` look at a reconciliation's sites rather than a dataset's rows. `minimums` lists from 1 to 10 `{ sites, percent }`, the sizes whole numbers from 1, in increasing order and each once, the percents from 0 to 100; `minVisits` is a whole number from 2 to 1,000. Both engines check them with the rest of a pack, with the same messages, when a pack is installed (decision D-17).
- **Check runs skip them; a reconciliation checks them.** A check run runs no coverage rule. A reconciliation checks the coverage rules of the built-in pack `tracewell.ogmp`, then those of each installed pack that holds any, in install order, over its sites as reconciled, before any investigation's adjustment (decision D-37): an adjustment explains a gap, it does not measure the site again. A pack's conventions (decision D-23) do not apply, as coverage is about the project's sites, not one dataset's.
- **What each primitive finds.** `site_sampling` takes the sites in the inventory, compared or not measured, as one population, and those measured at site level in the period, the compared ones, as its sample. It asks for the percent of the first minimum whose size the population does not exceed, and for none past the last; a sample below it, the measured times 100 under the percent times the count, is one finding about the sites together, giving the count, the measured, the sites needed (the share rounded up) and the percent. `site_follow_up` finds each compared site whose gap's 95% range lies above or below zero, measured on fewer visits than `minVisits`. `site_threshold` finds each compared site all of whose site-level measurements are non-detects and whose lowest detection threshold among them is above its inventory, giving that threshold: such measurements agree with any inventory below it, so they cannot test it. `site_screening` finds each site with screening detections in the period and no site-level visit.
- **The built-in OGMP pack.** `src/rules/packs/ogmp-0.1.0.json`, `tracewell.ogmp` 0.1.0, cites the U&R guidance and the Technical Clarification, and holds four rules (section 7.8). TW-OGMP-001 asks for the least share Matrix 1 gives, that of simple sites of low materiality: 10% of up to 100 sites, 5% of up to 1,000 and none of more, where the matrix asks under 5%. TW-OGMP-002 asks for a second visit to a site whose gap is significant; TW-OGMP-003 finds non-detects that cannot test the inventory; TW-OGMP-004 a site detected by screening only. Like the other built-in packs, it is a file read by both engines, its texts are translated (decision D-29), and a pack installed with its ID or one of its rule IDs is refused. Check runs do not record it, as they do not run it.
- **What a reconciliation gives (protocol 0.35).** `Reconciliation.coverage = { packs, checks }`: the packs whose coverage rules were checked, `{ id, version, sha256 }` as a check run records a pack (the OGMP pack's SHA-256 that of its file), and a `CoverageCheck` for each rule, in the packs' order and then the rules', with the rule's pack, ID, version, severity, title, explanation and source, its findings and how many there are. A check lists its first 1,000 findings; a finding names its site, or none when it is about the sites together, and gives its message filled from the rule's template, with the template and the values beside it for the interface to translate.
- **Findings are not issues.** A reconciliation records nothing and is worked out again after any change, so its coverage is shown with its result, not kept in the issues register.
- **Both engines alike.** `src/engine/coverage.ts` and `coverage.rs` check the same rules, in the same order, with the same messages, numbers written as JavaScript writes them; the parity suite compares the whole result.

**Consequences.**

- Methane › Reconcile shows the coverage rules below the investigations (section 15): how many find the sites short, from which packs, and each rule with its severity, title and ID, what it found or that it found nothing, why it asks and where it comes from. A finding about a site shows the site's rows, as its name in the sites' table does.
- An installed pack with coverage rules is checked from the next reconciliation on; a newer version takes the pack's place at the end of the install order.
- The pack's choices are judgements against the guidance, which the explanation of each rule states: a company that sorts its sites by complexity or materiality, or a regulator that expects more, installs a pack of its own with higher minimums or more visits.
- The TypeScript and native tests work out by hand the sampling rule at 0, 2, 9, 10, 100, 101, 1,000 and 1,001 sites, which sites the sample counts, the follow-up, threshold and screening rules, 1,000 findings listed of 1,001, and an installed pack's coverage rules checked after the OGMP pack's while a pack with none is left out; that check runs skip coverage rules; and the pack format's good and bad coverage checks. The parity suite refuses a sampling plan out of order, a percent above 100, a follow-up after one visit, the OGMP pack's ID and one of its rule IDs; compares the coverage of its reconciliation in both engines; and reconciles a project in both engines with the OGMP pack alone, then with a signed pack of coverage rules and a pack with none installed, then with the first pack upgraded. The browser tests show the coverage in both editions: the OGMP pack's four rules with their severities and titles, a site measured far above its inventory on one visit wanting another, its rows shown from the finding, and the other rules finding nothing.

**Rejected.**

- Findings as issues in the register. They belong to a reconciliation, which records nothing, and would go stale with the next change; an issue is about a dataset's rows, a finding about the project's sites.
- A fixed share of sites written in the code. OGMP 2.0 asks for a risk-based judgement; the shares are in the pack, where a pack of a company's own can ask for more.
- The whole of Matrix 1, by complexity and materiality. The reconciliation does not know which sites are complex or material, so the built-in pack asks for the least the matrix gives, and a sample short of it is short of every box of the matrix.
- Checking the results after the adjustments. An adjustment explains a gap with an investigation's finding; it does not measure the site again, so whether a site wants another visit depends on its measurements as reconciled.
- Coverage rules run by check runs on a dataset. A dataset holds one role's rows, not the sites a reconciliation brings together from the inventory, the measurements and the operating data.

### 3.29 Decision D-40 (R1): the methane reconciliation's outputs are validated packages of the project

**Context.** FR-MET-12 asks for the outputs a methane reconciliation is reported and verified by: the OGMP 2.0 reporting template, the EU Methane Regulation's templates once its implementing regulation is final, a reconciliation report in PDF and a verifier evidence package. A dataset's export (section 10) delivers one dataset's rows through a profile, reads them back, packages them and records the dataset. A reconciliation reads several datasets, records nothing and is worked out again after any change (decision D-36), so a report must say what the project's rows and settings give when it is made, and a verifier must be able to tell which rows, settings, technologies and rule-packs it came from. The PDF writer and its reader (decision D-25) already lay out, write and check a report line by line.

**Decision.**

- **One job for the outputs.** `exportMethane({ output, baseName?, target? })` (protocol 0.36) starts a job of kind `export` whose result is a `MethaneExportResult`. Protocol 0.36 has one output, `reconciliation-report`; protocol 0.37 adds `ogmp-workbook`, the OGMP 2.0 workbook; protocol 0.38 adds `verifier-package`, the verifier evidence package. Only an Analyst may export, as for a dataset (decision D-18). The job is refused for an output that does not exist, with the fix to choose the reconciliation report, the OGMP workbook or the verifier package, and for a project without reconciliation settings, as a reconciliation is; while a job is paused it is held (decision D-33).
- **The reconciliation is worked out again.** The job reconciles the project from its rows as its settings say (decision D-36), each site a pause point, so the output holds what the project gives when it is made, never a result shown earlier. The manifest records the SHA-256 of the reconciliation's canonical JSON (section 9.4), the same in either engine.
- **The pipeline of a dataset's export (section 10.2).** The job reports Reconciling, Writing, Reading back, Packaging, Verifying the package and Done, 0 to 5 of 5. The report is laid out, written as `reconciliation.pdf` (PDF 1.7, A4, the standard fonts, decision D-25) and read back by RB-PDF-STRUCTURE, RB-PDF-TEXT and RB-PDF-CONTENT, the last checking that the report names the SHA-256 of the reconciliation, the project's technologies, the built-in technology library, every rule-pack checked and every source file, each on a line of its own. The workbook is written as `ogmp-reconciliation.xlsx` by the workbook writer of the Excel profile (section 10), every sheet's header frozen at A2 and with a filter over its rows, and read back by RB-OPEN, RB-XLSX-STRUCTURE (the sheets in order, each header frozen, each filter over the header and the rows, no merged cells, no cell outside the rows and columns written), RB-XLSX-TYPES (every number stored as a number, every day and time with a date format, every text as text) and RB-XLSX-VALUES (every cell, the headers included, holds the value written, to the bit). The package, `<baseName>-<exportId>.zip` with the project's name as the base name unless one is given, holds the output, `README.txt`, `manifest.json`, `audit.jsonl` and `CHECKSUMS.sha256`, sorted and with the fixed timestamp. It is opened again and checked by RB-PKG-CHECKSUMS and RB-PKG-CONTENTS (the manifest validates and equals the one written; the README gives the reconciliation's SHA-256, every source file's, the rule-packs and the open warnings; every file is there), and the output inside it is read back again. Only when every check passes is the package offered and recorded.
- **The manifest.** `MethaneExportManifest` (format `tracewell-methane-export` 0.1) gives the export, the owner and the output; the project; the reconciliation's settings, period, draws, sites, sites compared, investigations and SHA-256; each dataset it read, with its role, technology, use, rows, rows counted and source file (its name, size and SHA-256); the built-in library's version and SHA-256 and the SHA-256 of the project's technologies; the rule-packs checked; the open warnings; the files with their sizes, SHA-256 and roles; the validation; and the head of the audit log.
- **What the report says.** Its title is "Methane reconciliation: <project>", under it the period and the export. A summary gives the project, the period and its hours, the sites by status, the totals of the compared sites (inventory, measured, the gap with its agreement and the ratio, each with its 95% range; the masses over the period; the measured rate with non-detects at zero, at their threshold and operating all the period), the gap after the investigations, the draws and their seed, the default uncertainty, the investigations, the coverage findings, the open warnings and the checksums. Tables follow: the sites with their inventory, measured rate and gap; their rows by kind; the measured rate under the other assumptions; the sites after the investigations; the investigations; the sites that call for an investigation and have none (decision D-37), with why; the coverage rules' findings (decision D-39); the datasets, with their role, use, rows, rows counted, the rows left out by reason and those noted; the source files; the technologies the datasets used, with their references; the rule-packs; and the decisions that shaped the reconciliation (technologies, roles, settings, investigations, attribution settings and rule-pack installs, with any revert of them). The method and how to verify the package close it. Rates and ratios have three digits after the point, rounded half away from zero from the shortest text that reads back as the number, alike in both engines. The report holds no rows.
- **What the workbook holds.** The values a Level 5 report under OGMP 2.0 draws on, at full precision, with numbers stored as numbers and a column's unit in its header; an empty cell where there is no value. Its title is "OGMP 2.0 reconciliation: <project>", its author the owner. Nine sheets, in order: **Summary**, an item a row with its text or its value, low, high and unit (the project, the period and its hours, the sites by status; the totals of the compared sites, each with its 95% range, the masses over the period in tonnes and the measured rate under the other assumptions; the totals after the investigations; the draws, the seed and the default uncertainty; the investigations, the coverage rules and their findings, the datasets not used and the sites to investigate; the checksums of the reconciliation, the technologies and the built-in library, its version, the rule-packs, the export, its time, the owner and the version of Tracewell); **Sites**, one row a site with its status and agreement, the inventory, measured rate, gap and ratio with their 95% ranges, the masses over the period, its sources, visits, measurements, non-detects, operating hours, hours not known (decision D-50) and share, screening detections, the measured rate under the other assumptions, its investigation's cause and adjustment, its results after the investigation and why it calls for one if it has none; **Visits**, one row a visit the reconciliation counted (one dataset's site-level measurements of a site on one UTC day), with its dataset, technology, day, the rate the site's measured rate is the mean of (each non-detect at half its threshold) and its measurements and non-detects, the sites in the reconciliation's order and each site's visits by dataset and day; **Investigations**; **Coverage**, one row a finding of a coverage rule, or one for a rule without findings, with its pack's version and SHA-256; **Datasets**, with their role, technology, use, rows, rows counted, rows left out, why one is not used, the columns of their run signal and what its readings mean (decision D-50), and their source file's name, size and SHA-256; **Left out and noted**, the rows left out by reason and those noted, a dataset at a time; **Technologies**, those the datasets used, with their thresholds, uncertainty and references; and **Decisions**, the entries that shaped the reconciliation, with their time, author, role, action and reason. It names every checksum the report names. It is not the template OGMP 2.0 members report in: it holds what that template asks of a reconciliation, typed and named, ready to copy.
- **What the verifier package holds.** What a verifier needs to check the reconciliation without Tracewell. The report and the workbook, read back as above. `reconciliation.json` and `technologies.json`, the canonical JSON (section 9.4) of the reconciliation and of the project's technologies, whose SHA-256 are those the manifest, the report and the workbook give; RB-JSON-CONTENT reads each back: it parses as the JSON written, is written as canonical JSON and has the manifest's SHA-256. A rows file for each dataset the reconciliation read, `rows/<dataset ID>-<name>.csv`, in the reconciliation's order. Each dataset's source file, once, byte for byte and stored rather than compressed, as `originals/<SHA-256>/<name>`, the path a project file gives it (section 11). A rows file holds every row of the dataset's working stage, in the order the reconciliation read it: the row's ID; its outcome, counted, left out, or not used when the reconciliation could not use the dataset; the site it counted for or was left out of; what it counted as (inventory rate, operating hours, detection, non-detect, screening detection or screening non-detect, or for a run signal's reading running, not running or state not known); its UTC day; its source (the inventory's, or the one a measurement by source is grouped by); the rate read in kg/h, a non-detect's being its technology's threshold, or for operating data the hours read, or the hours of the period a run signal's reading holds for (decision D-50); the 95% uncertainty drawn for the rate; and why (the reason it was left out, what was assumed of it, or why its dataset is not used); then the row's own columns as the CSV profile writes them, with formulas neutralized. Each is read back as a CSV export is, by RB-OPEN, RB-CSV-ENCODING, RB-HEADER, RB-ROWS and RB-VALUES, against digests of the outcomes and of the working stage. The outcomes are the reconciliation's own: it logs what it makes of each row as it reads it, so nothing is worked out a second time, and a log out of step with the rows is a defect that writes nothing. RB-PKG-CONTENTS checks besides that every source file in the package hashes to the name of its folder. The README explains the rows files' columns, says that rows excluded in the project are not among them (the audit log records each exclusion and why), and adds two steps to How to verify: the JSON files' SHA-256, and the source files by their folders. The native engine writes a rows file row by row from the working view and a log on disk, so a dataset of any size takes little memory; it writes them after the reconciliation without holding the engine, so a project changed in the meantime cancels the export, which records nothing (the TypeScript engine runs the job alone).
- **Open warnings.** The manifest counts, and the README lists, what a reader of the package should know of: the coverage rules' findings, the datasets the reconciliation could not use, and the sites that call for an investigation and have none.
- **What is recorded.** `export.create` with no target, the package's name as its new value and the `ExportRecord` as its payload, whose `profile` is the output and which names no dataset (`datasetId` is left out); the project's exports list it with the datasets' exports. A failed or cancelled export records nothing.
- **Both engines alike.** `src/export/methane.ts`, `methane-report.ts`, `methane-workbook.ts` and `methane-rows.ts` in the TypeScript engine and `methane_export.rs`, `methane_workbook.rs` and `methane_rows.rs` in the native one lay out the same report, write the same workbook, JSON, rows files, README and manifest and read them back with the same checks and messages; the parity suite compares them, apart from the times and the checksums that depend on them.

**Consequences.**

- The Reconciliation tab has Export report, Export workbook and Export verifier package for an Analyst once the project has settings (section 15). It shows the job's progress with Cancel, then the read-back checks, the package's name, size and SHA-256, the reconciliation's SHA-256, the sites and those compared, and the open warnings, with Save package.
- A dataset's PDF report and the reconciliation report share the PDF writer, its reader and the read-back checks; a dataset's Excel export and the OGMP workbook share the workbook writer and its reader.
- The TypeScript tests refuse an export without settings, of an output that does not exist and by a Reviewer; check every read-back check of a package, the manifest against the reconciliation, the README's open warnings and the report's title; check the workbook's sheets, its visits, sites, investigations, rows left out and decisions; check that a changed value, a number written as text, a missing sheet and an unfrozen header each fail their check, in both engines; check the verifier package's checks, files and roles, its JSON against the manifest, its rows files line by line (rows counted, left out and not used, the operating hours, a neutralized formula), JSON files that differ, are not canonical or do not parse, and a forged source file; and check the record and the audit entry, and that a cancelled export records nothing. The parity suite refuses the same exports in both engines, exports one project in both and compares the validation, the manifests, the reports' lines, the workbooks' sheets cell by cell, the verifier packages' JSON, rows and source files byte for byte, also after an edit, an exclusion and a dataset made unusable, the READMEs and the records. The browser tests export the report, the workbook and the verifier package in both editions and check them with an independent Python reader (`check_methane.py`: the checksums, the manifest, the audit log's links, the PDF through pypdf and poppler, the workbook through openpyxl: its sheets, frozen headers, filters, numbers, days, summary, sites, visits and checksums, and the verifier package's JSON against the manifest, its rows files through the csv module and its source files against their folders), and show the buttons disabled for a Reviewer.

**Rejected.**

- Exporting the result on screen. It may be stale, and a report must be reproducible from its package; reconciling again makes the report the project's present state.
- A dataset profile for the reconciliation. A profile exports one dataset's rows, and a reconciliation reads several datasets and is described by its own manifest.
- The rows in the report. A report is read and signed off; the verifier package carries the rows.
- Working each row's outcome out again for the verifier package. A second reading could drift from the one that counted the row; the reconciliation's reading logs it.
- The output stage's rows in the verifier package. The reconciliation reads the working stage (decision D-36); the rows files hold what it read, and the audit log the exclusions.
- The OGMP 2.0 reporting template's own layout. It belongs to OGMP 2.0 and changes between reporting years; the workbook holds the values the template asks of a reconciliation, which a member copies into the year's template.
- Rounded values in the workbook. A workbook is computed with; its values are the reconciliation's, at full precision, and the report rounds them for reading.

### 3.30 Decision D-41 (slice 5): Power BI and Tableau get a profile of their own

**Context.** FR-EXP-01 names Power BI and Tableau among the destinations. The CSV profile's label named BI tools too, but its file is written for databases and scripts, which read what they are told, and these tools guess what a text file holds:

- Power BI Desktop and Excel's Power Query give each column a type from its first 200 rows, and read numbers in the computer's culture, where a point may separate thousands. A column of decimals whose first rows are whole becomes a column of whole numbers.
- Power Query takes a date-time written with a `T` and a `Z` for a time with a zone, a type the Power BI model converts when it loads it.
- Both tools put a field's name between square brackets in their formulas, so the CSV profile's headers, `Name [unit]`, must be escaped in every formula that names them.
- A Power BI model takes `Rate` and `rate` for one column.
- Excel reads a text file without a byte-order mark in the computer's code page.

**Decision.**

- **A profile of its own.** `bi` (protocol 0.39), labelled Power BI / Tableau, for Power BI Desktop, Tableau Desktop and Excel's Power Query. The CSV profile is now labelled Databases, Python, R (CSV), and its file is unchanged.
- **`data.csv` in forms both tools read without guessing.** RFC 4180 with commas and CRLF, as the CSV profile writes it, but:
  - UTF-8 with a byte-order mark;
  - headers `Name (unit)`, and a date-time column without a unit headed `Name (UTC)`, unless its name says UTC already;
  - a decimal number always with a decimal point and never with an exponent: the digits of its canonical number (section 9.4) written out in full, so it reads back as the same double (`1e21` is `1000000000000000000000.0`, `1e-7` is `0.0000001`, `2` is `2.0`);
  - a whole number in digits;
  - a date-time in UTC as `YYYY-MM-DD HH:MM:SS`, with `.mmm` when its milliseconds are not zero;
  - dates, booleans, text and geometries as the CSV profile writes them.

  Formulas are never neutralised: neither tool runs them, and the apostrophe would show in every visual. The manifest records `neutralizeFormulas: false` whatever the request says.
- **`fields.csv`,** UTF-8 with a byte-order mark. One row per column, in order, gives:
  - its header, name, unit and type;
  - its type in Power BI (Text, Whole number, Decimal number, True/false, Date, Date/time);
  - its type in Tableau (String, Number (whole), Number (decimal), Boolean, Date, Date & Time);
  - its geographic role: Latitude or Longitude for the columns with those roles.

  Tableau Desktop has no script that reads a text file with given types, so the list says what to set.
- **`data.pq`, a Power Query (M) script,** UTF-8 with a byte-order mark. It is pasted into a blank query's Advanced Editor in Power BI Desktop or Excel. It reads `data.csv` from the folder the user sets (`C:\Tracewell\export\` until then) with `Csv.Document`: a comma, the number of columns, code page 65001, and CSV quoting, so a line break inside a quoted field stays in its value. It then promotes the headers and gives every column its type with `Table.TransformColumnTypes` in the culture `en-US`, so no type is detected and a point is always the decimal point. Column names are M text literals: `"` doubled, `#(` written `#(#)(`, and line breaks, tabs and other control characters as `#(cr)`, `#(lf)`, `#(tab)` and `#(XXXX)`.
- **Refusal.** Two columns whose headers are the same but for case would be one column to Power BI. The profile is then unavailable, with the reason and the fix: rename one of the two, or export as CSV.
- **Read-back.**
  - `data.csv` is read back by RB-OPEN, RB-CSV-ENCODING (with the byte-order mark), RB-HEADER (the `Name (unit)` headers), RB-ROWS and RB-VALUES. Every value is read in the profile's forms only: a decimal without its point or with an exponent is not a number, and a date-time with a `T` or a zone is not a date-time, so a value written in another form fails RB-VALUES.
  - RB-BI-FIELDS reads the field list: the byte-order mark, the header, and one row per column of `data.csv`, in order, as written.
  - RB-BI-SCRIPT reads the script with a tokenizer of the M language apart from the writer. It takes comments, text literals with every escape the language defines, names, numbers and punctuation, and refuses anything else. It then matches the script step by step: the file `data.csv`, the comma, the number of columns, code page 65001, every column's name and type in order against the header of `data.csv` and the column's type, and the culture `en-US`.
  - As for every profile, the files are read back again from inside the package.
- **The README** gains a section on opening the files in Power BI Desktop, Excel and Tableau Desktop.
- **Both engines alike.** `src/export/bi.ts` and `bi-readback.ts` in the TypeScript engine and `bi.rs` in the native one write the same three files byte for byte. They read them back with the same checks and messages. The native engine streams `data.csv` from the working view, as it does for the CSV profile.

**Consequences.**

- The Export centre shows the profile's card after the CSV profile's, and labels the two new checks.
- The TypeScript tests check:
  - the forms: decimals, 20,000 random doubles read back exactly, date-times, headers and M text;
  - a package's checks, files, lines and README, and that formulas are never neutralised;
  - the refusals;
  - faults: a decimal with an exponent fails RB-VALUES; no byte-order mark fails RB-CSV-ENCODING and RB-BI-FIELDS; a wrong type in the field list fails RB-BI-FIELDS; a changed script fails RB-BI-SCRIPT; a data file without its companions fails both.
- The native unit tests check the same forms and the script reader.
- The parity suite exports every CSV fixture in both engines. It requires the same three files byte for byte, and the reference readers' approval of the native files. It also compares numbers JavaScript writes with an exponent, date-times with and without milliseconds, a header the script must escape, the README and a refusal.
- The browser tests export the package in both editions and check it with an independent Python reader, `check_bi.py`. It checks the byte-order marks, every value in the profile's forms with the digests, the field list against the manifest, and the script's types through regular expressions.
- The files have not been opened in Power BI or Tableau in the test suites. Both are desktop programs for Windows or macOS (section 16).

**Rejected.**

- Keeping the CSV profile for BI tools. Its file suits a database or a script; Power BI and Tableau guess, and a profile is named by its destination (section 10.1).
- A Power BI template or project file, or a Tableau data source. Their formats belong to their vendors and change between releases. A CSV file, a field list and a script in the language Power Query documents can be read back and checked here.
- Numbers in the computer's culture. A file is read on other computers, and `en-US` in the script fixes the reading.
- Neutralising formulas. Neither tool runs them. A file to open in Excel directly is the CSV profile's, which neutralises them on request.
- Renaming columns that differ only in case. A rename changes what the column is called in every report built on it, so the user chooses.

### 3.31 Decision D-42 (slice 4): a register of the calculation methods, whose reference cases both engines run

**Context.** FR-PRC-05 asks that every calculation method have a cited source, a stated range of application and a reference test case. Each method was cited where it was written: in the unit registry (section 7.5), the CRS registry (decision D-15), the rule packs (section 7.8) and the methane decisions (D-36, D-38). There was no one place where a verifier or an engineer could read what the product computes with, how far to trust it and what it was checked against. The tests that checked the methods were spread through both engines' suites, as code that a reader of the product never sees.

**Decision.**

- **One file, read by both engines.** `src/engine/methods-2026.1.json` (format `tracewell-methods`, version `2026.1`) lists 18 methods in seven categories:
  - units: unit conversion through SI;
  - coordinates: EPSG methods 9602, 9603, 9606, 9807 and 9802 (geographic and geocentric coordinates, geocentric translations, the position vector transformation, Transverse Mercator and Lambert Conic Conformal);
  - calculated columns, and resampling;
  - checks: gaps in a time series, flatlines and spikes (the Hampel identifier);
  - data quality: the health score;
  - methane: the random numbers (xoshiro128\*\*), normal draws (Marsaglia's polar method), an uncertainty's lognormal spread, percentiles, a site's same-basis reconciliation and attribution's tangent plane.

  The TypeScript engine imports the file as text, and the native engine includes it when it is built, so both serve the same bytes. A released register is never edited; a change is a new version, as with the unit registry. Release 2026.2 (`src/engine/methods-2026.2.json`) adds the reading of local times in an eighth category, time zones (decision D-43). Release 2026.3 (`src/engine/methods-2026.3.json`) adds production days to resampling (decision D-44). Release 2026.4 (`src/engine/methods-2026.4.json`) adds time-weighted aggregates (decision D-45). Release 2026.5 (`src/engine/methods-2026.5.json`) adds the check for clock changes (decision D-47). Release 2026.6 (`src/engine/methods-2026.6.json`) adds Unix times and the qualities a source gives its readings (decision D-49). Release 2026.7 (`src/engine/methods-2026.7.json`) adds operating hours from run signals (decision D-50). Release 2026.8 (`src/engine/methods-2026.8.json`) adds values compared within a tolerance, in a ninth category, comparison (decision D-51). Release 2026.9 (`src/engine/methods-2026.9.json`) adds the totals and means of daily and monthly reports, in a tenth category, reports, and a dataset case may expect a report's figures (decision D-52). Release 2026.10 (`src/engine/methods-2026.10.json`) adds the properties of a gas from its composition, in an eleventh category, gas, and a dataset case may have a tolerance for each column (decision D-53). Release 2026.11 (`src/engine/methods-2026.11.json`) adds the density of LNG and the energy delivered at custody transfer (decision D-54). Release 2026.12 (`src/engine/methods-2026.12.json`) adds the difference of a product split by its factors (decision D-55). Release 2026.13 (`src/engine/methods-2026.13.json`) adds the boil-off of LNG (decision D-56). Release 2027.1 (`src/engine/methods-2027.1.json`) adds the emissions of an LNG cargo (decision D-57). Releases 2026.1 to 2026.13 stay as they were released.
- **What a method states.** Its ID, name and category, and the requirements it meets (FR-PRC-01 for unit conversion, for example). Then:
  - what it does, and its formula, with the order of operations where both engines must follow it;
  - its sources, each a citation with the figure, table or clause used;
  - its range of application and its accuracy;
  - where the product uses it, by command (Data › Convert units…, Methane › Reconcile);
  - its reference cases.
- **Two kinds of reference case, 46 in all, at least one per method.**
  - A function case (33) names one of 16 functions of the engines, with its input and the outputs expected.
  - A dataset case (13) gives a CSV file of a few lines and the steps to apply to it, as the protocol takes them but with columns named rather than identified. It expects one of three things: the values of named output columns with their unit; the rows a check flags, numbered from 1 and in a named column if it names one; or the error code the engine refuses with, such as `UNIT_GAUGE_ABSOLUTE` for a gauge pressure converted to an absolute one.

  Every case cites where its expected values come from: a source's worked example (IOGP Guidance Note 7-2 for the coordinate methods), working by hand, or a reference program independent of both engines (Vincenty's direct formula for the tangent plane, the authors' algorithms for the random numbers).
- **A tolerance says how far a result may differ, and why.** It is the method's accuracy, as for the tangent plane against the ellipsoid, or the rounding of the figures the source prints, as for the guidance note's examples. A function case has one tolerance for all its outputs or one for each. Results that are exact in double precision, such as the health score, the checks and a resample, have a tolerance of 0.
- **A schema holds the register to its form.** `schemas.methodRegister` (`src/model/schemas.ts`) requires:
  - strict objects, IDs in lower case with hyphens, and requirement IDs such as `FR-PRC-05`;
  - categories and functions from closed lists;
  - no blank text, and at least one source, use and case;
  - a CSV file of at least two lines, and an error code in capitals.

  Loading the register refuses one that fails, saying where, or that lists a method twice.
- **`listMethods` gives it (protocol 0.40).** It returns the register's version, the SHA-256 of its file, its basis and its methods in the file's order. The basis is one paragraph on how the methods are computed and checked. Both engines give the same register, key order included.
- **Both engines run every case in their tests.**
  - The function cases run through the functions themselves: `src/engine/methods.test.ts` in the TypeScript engine and `methods.rs` in the native one, each through its own code. A result outside its tolerance fails the build. Each engine's tests also require a case for every function on the list, and check that a wrong expectation fails.
  - The dataset cases run through the engine protocol, from importing the file to reading the values back, in the conformance suite (`tests/conformance/methods.test.ts`). They run on the TypeScript engine through each of its transports, and on the native engine, whose results the parity suite requires to be the TypeScript engine's to the bit.
- **The register's texts are translated; its sources are not.** The interface's template takes its basis, names, descriptions, formulas, ranges, uses and case titles (decision D-29). The sources are citations, shown as written with every figure.

**Consequences.**

- Help › Calculation methods… shows the register as the engine in use gives it (section 15): its version and SHA-256, its basis, and each category's methods. A method opens to its description, formula, range and accuracy, sources and uses, and its reference cases. Each case shows its title and source, its input (a function's, or the file and steps), what is expected, and the tolerance.
- The template holds 141 more messages (decision D-29).
- The TypeScript tests check:
  - the register's SHA-256, and that it is frozen and handed out as a copy;
  - the order of its categories;
  - the refusals of a method listed twice and of one without sources.

  The schema's tests take a valid register and 24 invalid ones.
- The browser tests open the dialog in both editions. They check the version and SHA-256, the categories, a unit conversion's formula, sources, uses, cases and file, and the tangent plane's cases and tolerances. The accessibility test checks the dialog with a method and a case open.
- The tangent plane's cases corrected decision D-38's figures for its accuracy, which are now the register's.

**Rejected.**

- The methods described in the documentation alone. A description that no test runs can drift from the code; a register case fails the build when it does.
- A register for each engine. Two registers would have to be kept alike by hand; one file in both cannot differ.
- Running the dataset cases inside each engine's unit tests. These would test the engine's functions, not what the user gets. Through the protocol, a case checks the import, the step and the values read back, as with the user's own data.
- Expected values taken from the engines' own results. A case would then show only that the code still does what it did. Each expected value comes from the source, from working by hand or from a program independent of both engines.
- Translating the sources. They are citations: a title, an edition, a clause and a figure must be found as written.
- Every operation of the product in the register. It holds the methods whose results a user reads as figures: a converted value, a coordinate, a calculated or resampled value, a check's flag, the health score and the methane reconciliation's figures. Reading files, drawing charts and writing exports have their own tests and read-back checks (section 10).

### 3.32 Decision D-43 (R2): times kept without their offset are read as the local times of a zone, the repeated ones by the order of each series

**Context.** Historians, SCADA systems and daily reports often keep times as the plant's clocks showed them, with no offset from UTC. Tracewell reads such a time as UTC and notes the assumption (TW-TIME-004), so a log kept in London summer time is an hour out. Each autumn, the hour in which the clocks go back holds every time twice. Reading such times needs each zone's rules, which both engines must hold to the bit, and a rule for which of the two instants a repeated time was.

**Decision.**

- **A registry of the IANA Time Zone Database, read by both engines.** `src/units/zones-2026e.json` (format `tracewell-zones`, version `2026e`, the database's release) holds:
  - the 312 zones of `zone1970.tab`, each with its countries, its offsets from UTC (in seconds, with daylight saving or not, and the abbreviation) and the changes between them from 1970-01-01T00:00Z to 2038-01-01T00:00Z, 17,709 in all;
  - 206 other names with a region, such as `Europe/Jersey` and `US/Central`, each a link to the zone whose clocks agreed with it over those years;
  - the names of 247 countries, from `iso3166.tab`.

  `scripts/build-zones.mjs` builds it from a release's compiled files, such as an operating system's `/usr/share/zoneinfo`. It writes the same file every time from the same release, with a zone or a link per line, so a new release shows as a readable difference. The TypeScript engine imports it as text and the native engine includes it when it is built. `schemas.zoneRegistry` holds it to its form. A released registry is never edited; a new release is a new file.
- **A local time is one instant, two, none, or outside the registry.** Both engines work in whole milliseconds, a local time counted as if it were UTC, so all the arithmetic is exact.
  - A time the zone's clocks showed once is that instant.
  - A time they showed twice, in the hour they went back, is repeated: the earlier instant or the later.
  - A time they jumped forward over is skipped.
  - A time is outside when one of the instants it could be falls outside the registry's years.
- **A fixed offset is a zone too.** `UTC+05:30` names a fixed offset, from `UTC-12:00` to `UTC+14:00` in quarter hours (`UTC+00:00`, never `UTC-00:00`). It holds for any year and repeats or skips nothing; its times are outside only before the year 1 or after the year 9999.
- **The `local_time` step reads a column (protocol 0.41).** `{ kind: 'local_time', columnId, zone, by }` names three things:
  - a date-time column whose times name no zone;
  - a zone: a registry zone, another name of one, or a fixed offset;
  - the series columns, perhaps none.

  It is a working step, as a conversion is. Its column `<column>~utc` replaces the times in their place and under their name, before every filter, so the checks, filters, resamples and exports see instants. The new column's time zone is `utc`, set by the user with high confidence by the method `local-time`; its evidence names the zone and the step.
- **Repeated times are told apart by the order of each series.** The series are the rows with the same values in the series columns; geometries are compared in their canonical form. A series is read in the order of its rows, or in reverse when its last time is before its first, as when a historian exports the newest first. Among the series' times that one change of the clocks repeated:
  - a time before one already read starts the second pass, and from then on every time is the later instant;
  - a time equal to the latest already read is the second of a pair, so the later;
  - any other time is the earlier.

  Empty times and excluded rows are not read, and an excluded row's instant is empty.
- **A reading that cannot be exact is refused.** Previewing or applying the step refuses:
  - skipped times, giving how many and the first with its row. The fix names the zone the times were kept in, a fixed offset if the clocks were never changed, or excluding those rows;
  - times outside the registry's years, or outside the years 1 to 9999 at a fixed offset;
  - a column already read, and one whose time zone the user set;
  - times that carry their offset, and a column that mixes both kinds. Detection gives such a column the method `mixed-zones`.

  A later edit that makes a time skipped or outside leaves its instant empty.
- **What a reading found is kept.** A preview and an apply give `localTime`:
  - the zone as named and the zone it leads to, and the registry's release;
  - how many times were read, how many were repeated and how many were read as the later instant;
  - how many changes of the clocks fell between the earliest instant and the latest.

  The step's audit entry keeps it with the registry's version and SHA-256, so a reviewer knows which rules read the times.
- **`listTimeZones` gives the registry (protocol 0.41).** It returns the release and the SHA-256 of the file, its source and years, and each zone with its countries, its comment and the offsets it keeps in the registry's last year. Then the other names, and the countries. Both engines give the same list.
- **The native engine reads the times in SQL.** A DuckDB function, `tw_local_time`, reads a time in a zone. Window functions over each series and change find the order and the second pass, so edits and exclusions are read again with the views. Window functions return rows out of order, so reading the working and output views in row order asks for that order.
- **A recipe keeps the step by column names.** Its plan names the times the step would refuse in the new data before anything is applied.

**Consequences.**

- Both engines' tests run 4,383 reference cases that Python's `zoneinfo` computed from the same release's compiled files (`src/units/__fixtures__/zone-cases.json`). They cover every zone's changes, the times just before and after each, repeated and skipped times, and times outside the registry's years.
- The conformance suite runs three scenarios on each transport of the TypeScript engine. The parity suite requires the native engine to give the TypeScript engine's answers for:
  - the registry, previews, results and rows;
  - the entries, checks, lineage, edits and exclusions;
  - filters, resamples and exports;
  - recipes, project files and refusals.
- The TW-TIME-004 note on a column is resolved once its times are read as instants.
- Data › Local time… opens a dialog (section 15). It offers the date-time columns whose times name no zone, and the clocks they were kept in:
  - a time zone, found by country, each shown with the offsets its present rules keep (Europe/London (UTC+00:00 GMT, UTC+01:00 BST)); a country with one zone chooses it;
  - or a fixed offset, from UTC-12:00 to UTC+14:00 in quarter hours.

  No zone is chosen at first, since a wrong one would move every time. For a zone, the user ticks the series columns, the ID columns ticked at first; a fixed offset repeats nothing, so it records none. The preview gives the step's description, the counts the reading found and the first rows as the clocks showed them and as instants, or the engine's refusal with its reason. Applying asks for a reason, and the project tree names the step by its zone.
- Release 2026.2 of the register of calculation methods (decision D-42) adds the method *Local times read as instants*, in the category time zones, with seven dataset cases: London's clocks going back, read per well; a log kept newest first; Sydney's hour and Lord Howe Island's half hour; a fixed offset in 1900; and the refusals of a skipped time and of a time before the registry's first year. Their instants come from Python's `zoneinfo`, a fixed offset's from the rule itself. The register holds 19 methods and 53 cases, 20 of them dataset cases, which both engines run and the parity suite compares.
- The template holds 64 more messages (decision D-29).
- The browser tests read a plant's log in both editions: London's zone chosen by country, each tag a series, the preview's counts and rows, and each instant in the grid through the repeated hour. Then a skipped time is refused with its reason and the same times are read at a fixed offset. The accessibility test checks the dialog.

**Rejected.**

- Reading the times with the operating system's time-zone library (JavaScript's `Intl`, the C library). Each engine would read with its own copy of the rules, which change with every release. One registry file in both cannot differ, and the audit entry names it.
- The earlier instant for every repeated time, as most libraries choose by default. A log kept through the night the clocks went back would then hold that hour's times twice, out of order, with the readings of the second hour landing on the first.
- Moving a skipped time forward by the change. That time never happened, and an invented instant would hide a logger set to the wrong zone.
- The database's whole history. It no longer keeps apart the history before 1970 of zones whose clocks have agreed since (`zone1970.tab`), and times after 2037 depend on rules that may still change. A fixed offset reads both.
- Names without a region (`GB`, `EST`, `GMT`). The database keeps them for compatibility, and some name an offset rather than a place; a fixed offset says the same thing plainly.
- A zone chosen for the user, such as the computer's own. Data from a plant in another country would be moved by the wrong rules with no sign of doubt, so the dialog chooses none until the user does.

### 3.33 Decision D-44 (R2): production days start at a whole hour on the clocks of a zone, and are named by the date they start on

**Context.** Production is reported by the production day and gas is traded by the gas day, and neither is the UTC day. A day from 06:00 on a plant's clocks has 23 hours the night they jump forward and 25 the night they go back. The EU gas day runs from 5:00 to 5:00 UTC in winter and from 4:00 to 4:00 UTC when daylight saving applies (Commission Regulation (EU) 2017/459, Article 3(16)), which is 06:00 in Berlin and 05:00 in London all year. The North American gas day starts at 9:00 a.m. Central Clock Time (NAESB WGQ Standard 1.3.1). Decision D-20 kept a resample's periods in UTC because local periods need each zone's rules; decision D-43 put those rules in both engines.

**Decision.**

- **A resample can name a zone and a day start (protocol 0.42).** The `resample` step takes two optional members after its interval:
  - `zone`: a registry zone, another name of one, or a fixed offset, as the `local_time` step takes them;
  - `dayStart`: a whole hour from 0 to 23.

  Without them a resample is as it was, its days starting at midnight UTC. A recipe keeps both.
- **A day starts at the first instant whose local time reaches its hour.** The local time is the time plus the offset the zone's clocks keep at that instant. Where the clocks jump over the hour, the day starts at the jump. Where they go back over it, the day starts at the first of the two instants that show it, so a time between the two is already in the new day. A row is in the last day to start at or before its time. Both engines work in whole milliseconds: the day is the local time less the start, in days of 24 hours rounded down, and one more for a time after the clocks went back over the next day's start.
- **A day is named by the local date it starts on.** A week is the seven days from a Monday. A month, quarter or year is the days whose dates it holds, so a gas month ends when the first gas day of the next month starts. The Period column holds that date, as before.
- **Hours stay in UTC.** A zone or a day start is refused for an hourly resample, and for a date column, which has no time of day.
- **The registry's years bound a zone.** A zone of the registry holds 1970 to 2037 in UTC. Previewing, applying or planning the step in a recipe refuses times outside those years before it checks the size. The refusal gives how many there are and the first with its row. The fix is a fixed offset, which holds for any year, or excluding those rows. A later edit that makes a time outside leaves its row out of the output, as a row without a time is.
- **The description says when days start.** For example, "Resample by day: Volume (sum); empty days marked; days start at 06:00 in Europe/Berlin", or "days start at 06:00 UTC" for a day start alone. Another name of a zone is shown with the zone it leads to: "Europe/Jersey (Europe/London)".
- **The audit entry names the registry.** The `step.apply` entry of a resample that names a zone records the registry's version and SHA-256, as a local-time step's does.
- **The native engine counts the days in Rust.** The resampler reads the output in row order, as before, and gives each row its day with the same arithmetic (`zones.rs`). It counts the times outside the registry as it reads them.

**Consequences.**

- Both engines' tests check the day of each instant against the zone's own reading of each day's start: the instant that shows the hour, the earlier of two, or the jump. They check around every change of every zone from 2020 to 2030, at ten day starts and nine times about each change, more than 50,000 cases in all.
- The conformance suite runs two scenarios on each transport of the TypeScript engine:
  - London's 25-hour day, months of production days, Chicago's gas day, the descriptions and the audit entry, and an edit to 1969;
  - every refusal.
- The parity suite requires the native engine to give the TypeScript engine's answers for:
  - previews in 18 ways for five intervals;
  - results, schemas, rows, entries, summaries and exports;
  - recipes and project files;
  - an edit that leaves a row out, and a resample after a local-time step;
  - 24 refusals.
- Data › Resample… (section 15) shows when each day starts (00:00 to 23:00) and the clocks the days are counted on, for a date-time column and an interval of a day or longer: UTC, a time zone found by country, or a fixed offset. The fields are those of Data › Local time…. On a zone's clocks the dialog waits for a zone to be chosen.
- Release 2026.3 of the register of calculation methods (decision D-42) adds the method *Production days*, in the category resampling, with eight dataset cases:
  - the EU gas day in Berlin, 25 hours long the night the clocks go back;
  - days from 05:00 in London, 23 hours long the night they jump forward;
  - gas days at 09:00 Central Clock Time, to months;
  - a start the clocks jump over, in London, and one they go back over, at Troll in Antarctica, whose clocks go back two hours;
  - a fixed offset in 1900;
  - the refusals of a time before the registry's first year and of an hourly resample in a zone.

  Their instants come from Python's `zoneinfo`. The resample method's formula and range now point to production days. The register holds 20 methods and 61 cases, 28 of them dataset cases, which both engines run and the parity suite compares.
- The template holds 25 more messages (decision D-29).
- The browser tests resample a meter's volumes by gas day from 06:00 in Berlin in both editions, through the 25-hour day. Then they refuse times before the registry's first year and resample them at a fixed offset. The accessibility test checks the dialog with a zone chosen.

**Rejected.**

- Hours on a zone's clocks. The hour the clocks go back would be two periods with one name; in a zone whose offsets are whole hours a local hour is a UTC hour anyway.
- Naming a day by the date it ends on, as some contracts do. Most reports name it by the date it starts on, and a calculated column can still move the label.
- Minutes in the day start. Production and gas days start on the hour, and a fixed offset such as UTC+05:30 covers a zone whose offset is not whole hours.
- Days of 24 hours from the first day's start. They would drift by an hour at every change of the clocks, and the days of the reports do not.

### 3.34 Decision D-45 (R2): time-weighted values weigh each reading by the time it holds for, split where periods meet

**Context.** Historians, SCADA systems and meters record a value when it changes, or at times of their own. A plain mean of a day's readings then weighs a burst of readings during an upset more than a quiet afternoon. Allocation and reporting need two other figures: the mean over time, and the amount a rate gives over a period, such as barrels from bbl/d or normal cubic metres from Nm3/h. Decision D-20 refused a sum of a rate, since it is not an amount, and offered nothing in its place. Both figures depend on how a value goes between two readings: held until the next, as a meter that records on change reports it, or in a straight line, as a quantity that changes smoothly is read. A period's share of a reading needs the instant the period begins, so that a production day of 25 hours (decision D-44) weighs 25 hours.

**Decision.**

- **Three time-weighted methods (protocol 0.43).** A resample's values can take three more methods, for number columns:
  - `time_mean`, the time-weighted mean: each value times the time it holds for in the period, added up and divided by that time. It keeps the source's unit and quantity.
  - `time_total`, the total over time: the same sum over the rate's unit of time. It is an amount in the rate's amount unit, such as bbl for bbl/d. Only a column of a rate with a unit of the registry has one.
  - `time_covered`, the hours with a value: the time in the period for which a reading gives a value, in hours (h).

  Their columns are named after the source and the method, such as "Oil (time-weighted mean)", "Oil (total over time)" and "Oil (hours with a value)".
- **How values go between readings.** The step takes an optional `interpolation` after its values:
  - `step`: each value holds until the next reading;
  - `linear`: a straight line from each reading to the next.

  A resample of a date-time column with a time-weighted value must name one. A resample with no time-weighted value, or of a date column, must not. A recipe keeps it.
- **Readings.** A series' readings are its rows whose time falls in a period, in time order. At one time, the last row in row order holds. A date-time's reading holds until the next reading, so the last reading of a series holds for no time. A date's reading holds for its day, or until a later reading that day, so a date with no row has no value. With `step`, a reading with no value leaves its time without one. With `linear`, the time between two readings has a value only when both have one.
- **The time is split where periods meet.** The time a reading holds for is split at the first instant of each period it reaches. For production days, that instant is the day's start on the zone's clocks. A reading held across a period without rows gives that period its time-weighted values; its Rows stay 0 and its Gap true, so it is not taken for a reading. With empty periods left out, a reading's time is weighed only in the listed periods it reaches: its own and the one its time ends in.
- **Both engines do the same arithmetic.** Each share of a reading's time adds value × milliseconds and milliseconds to its period, in time order. A linear share adds the mean of the line at its two ends × milliseconds; the line takes each reading's own value at that reading's time. From the two sums:
  - the mean is the first over the second;
  - the total is the first over the milliseconds of the rate's unit of time (86,400,000 for a day);
  - the hours are the second over 3,600,000.

  A period with no time with a value has no mean and no total, and 0 hours. A result that is not finite is empty.
- **The registry splits each rate.** A rate's unit is the registry's unit of its amount over a unit of time, such as bbl/d, Nm3/h or kg/s. Every rate of the registry splits so, and its factor is the amount's over the time unit's, within rounding. A sum of a rate is still refused, and its fix now offers the total over time.
- **Refusals.** Each of these is refused with its fix:
  - a total over time of a column that is not a rate, or of a rate without a unit of the registry;
  - an interpolation other than step or linear, one with no time-weighted value, and one for a date column;
  - a time-weighted value of a date-time column without an interpolation;
  - a time-weighted value of a column that is not a number.
- **The description says how values go between readings.** It ends "values held from each reading to the next", "values in a straight line from each reading to the next" or, for dates, "each date's value held for its day".
- **The native engine weighs in Rust.** The resampler keeps each series' readings as it reads the output in row order, and weighs them once the size is checked, with the same arithmetic (`resample.rs`). The first instant of a day on a zone's clocks comes from `zones.rs`, and a rate's parts from `units.rs`.

**Consequences.**

- Both engines' tests check the first instant of each local day around every change of every zone, at four day starts: its local day is that day and the instant before it is in an earlier one. That is more than 100,000 cases. They also check a day the clocks skipped (Apia, 30 December 2011), the ends of the registry's years, and that every rate of the registry splits.
- The conformance suite runs three scenarios on each transport of the TypeScript engine:
  - two wells read at irregular times, held, in a straight line and with empty days left out, and the audit entry;
  - London's 25-hour production day with totals in Nm3, and a daily report's dates by month;
  - every refusal.
- The parity suite requires the native engine to give the TypeScript engine's answers for:
  - generated wells data resampled in 12 ways, each with some total that is not a whole number;
  - previews, descriptions, schemas, rows, entries and exports;
  - an edit, recipes and project files;
  - a daily report's dates by month;
  - 18 refusals.
- Data › Resample… (section 15) offers the three methods where a column allows them, the total over time only for a rate with a unit. Once a time-weighted value of a date-time column is chosen, it asks how values go between readings, with step first. For a date column, it says that each date's value is weighed by its day.
- Release 2026.4 of the register of calculation methods (decision D-42) adds the method *Time-weighted aggregates*, in the category resampling, with six dataset cases:
  - a well's day, held and in a straight line;
  - London's 25-hour production day;
  - a daily report's dates to a month's total;
  - the refusals of a total over time of a pressure and of date-times weighed without an interpolation.

  Their values are worked by hand from the readings. The resample method's range now names the total over time as the amount of a rate. The register holds 21 methods and 67 cases, 34 of them dataset cases, which both engines run and the parity suite compares.
- The template holds 37 more messages (decision D-29).
- The browser tests run in both editions. They preview two wells by day, held and in a straight line, and resample them held: the oil's total over time in barrels, the pressure's time-weighted mean and the hours with a value. Then they resample a daily report by month. The accessibility test checks the dialog with a time-weighted mean.

**Rejected.**

- A total over time from a fixed number of hours per period. It would be an hour wrong on a 25-hour production day, and days wrong in a month.
- Holding the last reading to the end of its period or of the series. Nothing says how long it held. The hours with a value show the time left without one.
- Holding a date's value until the next date. A missing date in a daily report is a missing report, not a day at the value before.
- A line across a reading with no value. A missing value is no value, as in decision D-20.
- An interpolation for dates. A date has no time of day to draw a line from.

### 3.35 Decision D-46 (R2): historian exports are read as their engineers read them

**Context.** Most plants keep their process data in a PI System, and its exports have three habits.

- **Times.** They are written as `DD-MMM-YY hh:mm:ss`, such as `17-Dec-26 00:00:00`: a month name and a two-digit year.
- **States.** Where a scan fails, the historian records a digital state of its System State Set in place of a value, such as `I/O Timeout`, `Shutdown`, `Bad` or `Scan Off`.
- **Tags.** A long export has one row per tag and time: Tag, Timestamp, Value.

Tracewell read such a file as text throughout:

- the times fitted none of its date families;
- the states turned numeric columns into text;
- with no identifier, the rows of all the tags made one series. Their shared times read as duplicates, and one tag's missing hours hid behind the other tags' rows.

**Decision.**

- **Day, month name, year (protocol 0.44).** A date format `d-mon-y`. A date is:
  - a day of one or two digits;
  - an English month name, abbreviated or in full, with case ignored;
  - a year of four digits or two;
  - one hyphen, slash or space between the parts, the same both times.

  A time may follow, as in the other families. The month names are the C (POSIX) locale's, as strptime's `%b` reads them, so `Sept` and names in other languages are not months. Among the families, ties go to ISO, then year/month/day, then day and month name, then the ambiguous day/month.
- **Two-digit years by the POSIX rule.** 69 to 99 are 1969 to 1999, and 00 to 68 are 2000 to 2068, as strptime's `%y` reads them (IEEE Std 1003.1-2017). The rule is fixed, so a reading never depends on the day it runs.
  - With a two-digit year, the column's format is assumed (medium, method `two-digit-year`), and the evidence says how the years are read.
  - With four-digit years, the format is high.
  - Either way it raises no TW-TIME-005: the month name settles the order.
- **States are no value among readings.** Fifteen states of the PI System's System State Set are null markers of a column that holds a reading: a number other than a sentinel, native or written with either decimal separator. The states are Arc Off-line, Bad, Bad Input, Calc Failed, Comm Fail, Configure, Equip Fail, I/O Timeout, Invalid Data, No Data, Over Range, Pt Created, Scan Off, Shutdown and Under Range.
  - They match the exact trimmed text.
  - They are adopted with high confidence (method `historian-state`). The evidence says they are states the historian records in place of a reading.
  - A column of states alone keeps them as text, since it may be a status.
  - As other markers, they raise TW-DQ-006, and their cells count as missing (TW-DQ-001).
- **A series key beside times.** A table with a date or date-time column and no identifier takes a series key. It is a text column whose values repeat and whose name holds one of the words tag, tagname, point, pointname, well or meter and no other word but name: `Tag`, `TagName`, `Point name` or `Well`, but not `Name` or `Meter type`.
  - Of two such columns, the one with more distinct values is the key.
  - Its role is `id`, assumed (medium, method `series-key`), and the evidence names the time column.
  - The time checks and the duplicate key then read each series on its own (section 8.3).
- **Both engines detect alike.** `detect.rs` and `parse.rs` hold the same family, month names, year rule, states and series key, and `import.rs` and `overrides.rs` take the format. An override may set it.

**Consequences.**

- The messy-file library holds two historian exports. Their generator draws each tag's readings only where a reading stands, so the spike check reads them as the rules will once the states are empty.
  - `csv_historian_pi_long.csv`: 67 rows of three tags with five states and one tag's five missing hours.
  - `csv_historian_pi_wide.csv`: 24 rows, one column per tag, with five states. A valve's `OPEN`/`CLOSED` column and a column of `Scan Off` stay text.

  The golden detection, rules and parity suites cover them in both engines.
- Both engines' tests read dates in the format: case, separators, years 68 and 69, leap days and refusals. They also cover type inference, the adoption of states and its evidence, and series keys.
- The template holds no new messages. The format shows by its code, and detection evidence is shown as written.
- The browser tests run in both editions. They preview the long export, import it, and find the gap within its tag and no duplicates. Then they preview the wide export.

**Rejected.**

- Excel's 1930 to 2029 window, or one around the current year (Oracle's `RR`). The first is a setting of each machine, and the second changes a reading with the day it runs.
- States matched in any case, or in a column without readings. A column of `Shutdown` and `Running` may be a status record. The historian's own text keeps states apart from words.
- A rule of its own for states. The built-in packs are released files, and the native engine refuses a project whose packs differ, so a new rule waits for releases of a built-in pack side by side, as the daylight-saving check does. TW-DQ-006 reports them meanwhile.
- Any text column of repeated values beside times as the key. A meter type or a status would split one series into several.

### 3.36 Decision D-47 (R2): built-in rule packs are released side by side, and a project moves to a later release by a logged decision

**Context.** Each built-in pack had one release, 0.1.0, since slice 1. A `check.run` entry records the packs it ran, the project file stores their JSON, and opening a project runs each check run again: the native engine refuses a project whose recorded packs are not the ones it runs. A new rule in a built-in pack would therefore have made every saved project fail to replay in one engine and report other issues in the other.

R2 asks for a daylight-saving check. A log kept in local clock time, imported without a zone, is read as UTC (TW-TIME-004), and each change of its clocks shows as a stretch skipped in spring and repeated in autumn. TW-TIME-003 sees no gap in one step of two hours among steps of one, and TW-TIME-001 reports the repeated hour as a duplicate without saying why.

**Decision.**

- **Releases side by side.** Each release of a built-in pack is a file of its own, `src/rules/packs/<name>-<version>.json`, never edited once released, and both engines carry every release (`rules/packs.ts`, `rules.rs`). This version carries `tracewell.generic-dq` 0.1.0 and 0.2.0 and `tracewell.system` 0.1.0; decision D-48 adds `tracewell.system` 0.2.0, and decision D-49 `tracewell.generic-dq` 0.3.0. The OGMP pack (decision D-39) is not run by check runs and keeps its one release.
- **The releases a project runs (protocol 0.45).** A new project runs the latest releases, and its `project.create` entry names them (`rulePacks`). A project made before D-47 names none and runs the first releases, as it always did.
  - Check runs, and their replays, run the project's releases. `listRulePacks` returns their rules, then the installed packs'.
  - `ProjectSummary.builtinPacks` lists the project's releases, and `ProjectSummary.newerBuiltinPacks` the later releases this version carries.
- **The update.** The decision `update_rule_packs` (an Analyst's, with a reason) moves the project to the latest releases. Its audit entry, `rulepack.update`, records the releases before and after.
  - It checks nothing again. The next check run runs the new releases; until then the issues raised stand.
  - It is refused when the project runs the latest releases already: "The project already runs the latest releases of the built-in rule packs: …", with the fix to run the checks as they are.
  - It cannot be reverted, as an install cannot. The project file keeps every release a check run ran, so each earlier run replays with its own.
- **A release this version does not carry.** A project that names one, as a later version may save, opens read-only: its replay stops at the entry with "Entry {seq} runs release {version} of the rule pack {id}, which this version of Tracewell does not carry." and the fix to open it with the version that saved it, or a later one (TW-PRJ-003).
- **The clock-change check (TW-TIME-008, `clock_change`).** Release 0.2.0 of `tracewell.generic-dq` adds TW-TIME-008, a warning, after TW-TIME-007 (section 7.8). It reads the first time column when its values are date-times whose zone the import assumed, each series on its own, in row order.
  - The series' regular step is the median of its steps longer than zero. There must be at least two such steps, at least half of them must equal the median, and for an even count the two middle ones must be equal. A series without a regular step is not checked.
  - A step δ other than the regular step d moves the clock by δ − d. The later row is flagged when some zone of the time-zone registry (decision D-43) changed its offset by that amount at a local time after the earlier reading's and no later than the later reading's less the amount. On the nights London's clocks change, that is a step of two hours across 01:00, or a step of zero at 01:00.
  - The issue names the time column and the two offsets of the change found on the most steps, then in the most zones, the lower first: "2 rows follow times in Timestamp that skip or repeat as clocks change between UTC+00:00 and UTC+01:00." An offset is written `UTC±hh:mm`, with its seconds only when it has some.
  - Both engines index the registry's changes by how far the clocks moved, in order of local time, and search the index alike (`units/zones.ts`, `zones.rs`).

**Consequences.**

- The messy-file library holds `csv_scada_local_clock.csv`: two meters' hourly log in local clock time, FT-101 across the night the clocks went forward on 29 March 2026, and FT-102 across the night they went back on 25 October. It raises TW-TIME-008 on 2 rows, and its repeated hour TW-TIME-001 and TW-DQ-003. The golden detection, rules and parity suites cover it in both engines.
- Release 2026.5 of the register of calculation methods (decision D-42) adds the method *Clock changes in times without a zone*, in the category checks, with seven dataset cases: both of London's changes, Sydney's in April, Lord Howe Island's half hour, a reading missed on a night without changes, times written in UTC, and a series without a regular step.
- Data › Update built-in rule-packs… asks for the reason, and is enabled only while a later release exists. The status bar names the releases the project runs, says when later ones exist and names them in its tooltip; Properties lists both.
- The parity suite opens a project saved before D-47 in both engines and compares the releases, the check runs before and after the update, the refusals and the entries, then opens each engine's file in both.
- The browser tests run in both editions: a new project's clock-change issue, and a project saved before D-47 moved to the latest releases.
- The translators' template holds the new rule's texts, the decision's refusals, the register's new texts and the interface's.

**Rejected.**

- Editing release 0.1.0. Every project saved with it would replay to other issues in one engine and not at all in the other.
- Moving every project to the latest releases when it opens. What its earlier check runs reported would change with no decision in its log.
- Checking again at the update. A check run is the user's to start, and the log keeps the two apart.
- Flagging any hour skipped or repeated. Outages and resent readings skip and repeat hours too; only a stretch that matches a change some zone made at that local time is flagged.
- A check that asks for the log's zone first. The issue asks the user to confirm the zone; the local-time step of decision D-43 then reads the times in it.

### 3.37 Decision D-48 (R2): the sheets of one daily report read as one dataset

**Context.** A field's daily production reports are often kept in one workbook, with a sheet for each day. Each sheet has a title and the report date above a table of wells, a Total row under the table and remarks below it. Tracewell read one table of one sheet, and the first table of the first visible sheet was the default. On such a workbook that was the title block. The user then had to:

- choose the table on each sheet;
- import each day on its own and append the days;
- find each day's Total row, which reads as another well and doubles every sum.

R2 asks for daily-report imports beside the historian's (decision D-46).

**Decision.**

- **The table a sheet is read for.** A data table has at least two columns and two rows of data.
  - A sheet's default table is its data table with the most rows of data, the first of them on a tie, else its first table. The sheet's `SheetInfo.defaultTable` gives it.
  - A table other than the first is detected with method `most-data-rows`, and TW-IMP-002 names the others.
  - The default sheet is the first visible sheet with a data table. Failing that it is the first visible sheet with a table, then the first with values, then the first visible sheet, then the first sheet. When a visible sheet with tables but no data table comes before it, the sheet is detected with medium confidence and method `first-visible-sheet-with-data-table`.
- **Sheets alike (protocol 0.46).** Sheets are alike when they are visible and hold a data table with the same first and last sheet column and the same flattened header as the table read; the first such table of each sheet is read. The chosen sheet is always among them, with its chosen table, and they are listed in workbook order.
  - `SniffResult.alikeSheets` lists them when there are at least two.
  - The preview reads them as one dataset (`XlsxOptions.sheets`; detection `sheets`, medium, method `same-table`, assumed). The evidence names the sheets read, and the sheets that hold the table without two rows of data and are not read, such as the templates for the days to come.
  - A hidden sheet is never read with them.
- **The column added.** Rows of sheets read as one carry one more column, the last:
  - `Report date`, when a cell above the table holds a date or a date-time on every sheet. It is the first such cell in reading order on the first sheet. Detection `reportDate` gives that cell, such as `C2`, with high confidence and method `date-above-table`.
  - Otherwise `Sheet`, which names each row's sheet (method `sheet-name`).
- **Totals rows.** A table's last row is a totals row when all of these hold:
  - at least one row is above it;
  - it holds at least one number;
  - its other cells are blank or total labels, with at least one label;
  - each number equals the sum of its column's numbers above it, within 10⁻⁹ × max(1, |sum|).

  A total label has at most four words, all from total, totals, sum, grand, field, daily, overall, all, wells and production, and one of them total, totals or sum: `Total`, `Totals:`, `Grand total`, `Field total (all wells)`. Words are compared in ASCII lower case, with `(`, `)`, `:` and `.` read as spaces, so both engines read a label alike.

  When a totals row is found on any sheet read, the totals rows are left out (`XlsxOptions.totals: 'leave-out'`; detection `totals`, high, method `sums-rows-above`). This holds whether one sheet is read or several.
- **Locators.** A row of sheets read as one is located by the sheet's position among them times 10,000,000 (`SHEET_ROW_STRIDE`), plus its sheet row. A sheet has at most 1,048,576 rows.
  - The dataset's source records the sheets, the added column and the date's cell (`TableSchema.source.stack`).
  - A table that does not start in column A records its first column (`source.firstCol`). A cell's locator therefore names the sheet column, as `'04'!D7`. Before, a table to the right of column A was given the wrong column letters.
  - The added column's cell reads as the date's cell, `'04'!C2`, or as the sheet alone.
- **Choosing again.** A sheet or table chosen in the settings or by an override is laid out again as layout detection found it. The options carry `dataStartRow: 0`, which no table has, and the engine takes the table's own header rows and columns. A table index that names no table then gives a preview without columns, as a sheet without a table does.
- **Overrides (protocol 0.46).** `sheets` and `totals` are overridable properties of a workbook's dataset, and are structural, as the sheet and table are.
  - `sheets` is a list of at least two different sheets, or null to read the chosen sheet alone. The list asks for the sheets alike, which are found again for the table read.
  - `totals` is `leave-out` or `keep`.
  - An import reads the sheets its settings name. A sheet without a table of the same columns is refused: "Sheet "{name}" holds no table with the columns of the table read from sheet "{sheet}"."
- **TW-IMP-002 (`tracewell.system` 0.2.0).** Release 0.1.0's note says the first table was imported, which the default table no longer is.
  - Release 0.2.0 says "The sheet holds more than one table; one of them was imported ({detail})". Its explanation points to the import preview for another choice.
  - New projects run it with `tracewell.generic-dq` 0.2.0, and a project on the first releases moves to it by the update of decision D-47.
- **Both engines alike.** `src/formats/xlsx/stack.ts` and `xlsx/stack.rs` hold the same rules, and both importers, locators, overrides and row estimates use them.

**Consequences.**

- The messy-file library holds `xlsx_daily_reports_month.xlsx`, a month's reports of six wells to the 5th. It has:
  - sheets 01 to 05, the fourth with a "Prepared by" line that moves its table down a row;
  - two templates for the days to come, dated by formula and holding no wells;
  - a summary with other columns, and a hidden sheet of lists.

  It reads as 31 rows with the report dates and without the Total rows. A well entered twice on the 5th shows as a duplicate. The golden detection, rules and parity suites cover it in both engines.
- The parity suite compares the two engines on the workbook:
  - its previews with settings, and the refusals;
  - nine overrides in turn, and the lineage of every column at three rows;
  - the issues after the overrides, and an import of one sheet alone with its totals row.
- The import preview's settings offer "Read the {count} sheets with this table as one dataset" when sheets are alike, and "Leave out totals rows" when a totals row is found. Choosing another sheet keeps the request to read sheets as one. Properties names the sheets read as one in the dataset's source.
- The browser tests run in both editions:
  - the month read as one, with the date's lineage;
  - one sheet read alone with its totals row;
  - the summary chosen first, then a day.
- The template holds 15 more messages: the detections' texts, the refusals, release 0.2.0's two texts and the interface's labels.

**Rejected.**

- Reading every visible sheet with a table, or sheets whose names look like days. A summary or a sheet of lists would join the data, and names differ between sites. The columns decide.
- Matching headers wherever they stand. A dataset's source records one first column, and its locators must name each sheet's cells.
- Leaving out a row by its label alone. A well or a battery may be called Total, so the sums decide. Only the last row is looked at, as daily reports put the total last, so subtotals within a table stay.
- The date from the sheet's name. Names such as 01 to 31 carry no month or year; the report says its date above the table.
- Editing release 0.1.0 of `tracewell.system`. Projects saved with it would replay to other words (decision D-47).

### 3.38 Decision D-49 (R2): SCADA exports are read with their Unix times and the qualities their source gave

**Context.** SCADA systems and their historians export tables of readings that carry two things a generic reader gets wrong:

- the time as a Unix time, a whole number of seconds or milliseconds since 1970-01-01 00:00 UTC, such as `t_stamp` in a historian's table or `epoch` in a flow computer's log. It reads as a large whole number, a measurement with no unit;
- the quality the source gave each reading: an OPC DA quality code (192 good, 24 a lost link, 68 a last usable value) or an OPC UA status name (`Good`, `BadCommunicationError`, `UncertainLastUsableValue`). It reads as one more measurement or text, and nothing checks it.

A reading its source marked bad then looks like any other, and it is averaged, totalled and reconciled with the rest. R2 asks for SCADA and historian exports read as their engineers read them (decision D-46).

**Decision.**

- **Unix times (protocol 0.47).** Two date formats, `unix-s` and `unix-ms`.
  - A column of `integer` or `number` type with no unit, whose header names a date or a time, is read as Unix times when every value is a whole number and they all lie in the years 1990 to 2099, as seconds (631,152,000 to 4,102,444,799) or as milliseconds. The date words now include `stamp`, `tstamp`, `epoch` and `unix`. Excel serial dates are tried first, and seconds and milliseconds are never mixed.
  - The type `datetime` is detected with medium confidence, so assumed (method `unix-time`), and its evidence gives the span read: "Whole numbers in a time-named column are read as milliseconds since 1970-01-01 00:00 UTC (Unix time): 2026-07-01T00:00:00.000Z to 2026-07-01T00:19:00.000Z." The date format is high (method `value-pattern`), and so is the time zone, `utc` (method `unix-time`), as Unix time counts from UTC.
  - A value is text of an optional minus sign and 1 to 16 digits, or a stored whole number, of at most 2⁵³ − 1, giving an instant in the years 1 to 9999. A `date` column in a Unix format holds the instants at midnight UTC; others do not fit it (TW-DQ-004).
  - An override can give either format to a column, which reads its values when the column's type is `date` or `datetime`. An edit of such a column is read in its format: `1782864600` is a time, and `2026-07-01 00:02:00` is refused.
- **The quality role (protocol 0.47).** A column role `quality`: each row's quality as its source recorded it. It is detected, with high confidence, for a column with no unit
  - named for quality (`quality`, `qual`, `opcquality`, `integrity`, `dataintegrity`) whose values are all whole numbers that are OPC DA quality codes, at least one of them good (method `opc-quality`);
  - or named for quality or status (`status`, `statuscode`) whose values are all quality words (method `quality-words`).

  It is tried before the spatial and identifier roles. An override can give the role to any column. A quality column is not a measurement, so the unit, range, flat-line and spike checks leave it alone.
- **Levels.** Both engines classify qualities alike (`units/quality.ts`, `quality.rs`).
  - An OPC DA quality, 0 to 255, has the level of its two highest bits: 11 good, 01 uncertain, 00 bad. Codes 128 to 191 (10) have none.
  - Its substatus, the six highest bits, names it in a check's detail as the OPC DA specification does: `24 (Bad: Comm Failure)`, `68 (Uncertain: Last Usable Value)`, `216 (Good: Local Override)`.
  - A quality word starts with `Good`, `Uncertain` or `Bad` in any ASCII case, followed by nothing or by a character other than a lower-case letter. `GoodLocalOverride` and `Bad_SensorFailure` are words; `Goodness` is not.
- **The check `source_quality` (protocol 0.47).** It takes a level, `bad` or `uncertain`, and flags the rows of each quality column whose quality is at that level. A value with no level counts as bad, as nothing says the reading is good. An empty cell is left to TW-DQ-001. The detail names up to three of the qualities found, then `…`.
- **`tracewell.generic-dq` 0.3.0.** It holds the rules of 0.2.0, with two more after TW-DQ-007:
  - TW-DQ-008, a reading marked bad by its source (error);
  - TW-DQ-009, a reading marked uncertain by its source (warning).

  Both cite the OPC Data Access Custom Interface Standard 3.00 and OPC Unified Architecture Part 4 (IEC 62541-4). New projects run 0.3.0, and a project on an earlier release moves to it by the update of decision D-47. Releases 0.1.0 and 0.2.0 are kept beside it, unchanged.
- **Register of calculation methods 2026.6.** Release 2026.6 of the register (decision D-42) adds two methods, each with three dataset cases:
  - *Unix times read as instants*, in the category time: seconds, milliseconds, and whole numbers before 1990, which stay numbers;
  - *Readings their source marked bad or uncertain*, in the category checks: OPC DA codes, OPC UA status names, and scores out of 100 under `Quality`, which are not qualities.

**Consequences.**

- The messy-file library holds two SCADA exports, made by the generator:
  - `csv_scada_unix_ms_opc_quality.csv`, a compressor station's historian table: two tags each minute, with milliseconds and OPC DA codes. The two readings of a lost link (24) and two last usable values (68) are flagged; an operator's override (216) is not.
  - `csv_scada_unix_s_status_words.csv`, two meter runs' flow computers: hourly, with seconds and OPC UA status names. A meter that did not answer and a failed sensor are flagged bad, and a last usable value uncertain.

  The golden detection, rules and parity suites cover both in both engines.
- The parity suite compares the two engines on files written for it:
  - the previews and imports of Unix times and qualities, and of columns that are neither (before 1990, mixed, a fraction, a unit, a code with no level);
  - seven overrides, each followed by a check run, and two refused;
  - ten edits, two of them refused, each followed by a check run;
  - every cell's lineage, and the project file, which both engines open to the same state.
- The browser tests run in both editions: each export previewed with its Unix times and its quality column, its bad and uncertain readings flagged, and one of them corrected by an edit.
- The override dialog offers the role `quality` and the formats `unix-s` and `unix-ms`.
- The template holds 26 more messages: the role's name, the two rules' texts and the register's texts for its two new methods.

**Rejected.**

- Reading any large whole numbers as Unix times. Counters, totals and identifiers are whole numbers too. The header must name a time, and the span 1990 to 2099 keeps small counts from reading as 1970.
- Nanoseconds. A time since 1970 in nanoseconds is larger than 2⁵³ and does not fit the engines' numbers exactly. Microseconds are left until an export needs them.
- Leaving out or emptying the readings marked bad on import. They are what the source recorded; the checks flag them, and the user excludes them, or accepts them, with a reason the log keeps.
- Reading a value that is not a quality as good. Nothing says the reading is good, and a quality column with other values in it is itself in doubt.
- Finding a quality column by its name alone. A `Status` column of `Running` and `Stopped` is the equipment's state, not the reading's quality. And a `Quality` column of codes none of them good would say every reading failed, which is likelier a score or a grade.
- Editing release 0.2.0 of `tracewell.generic-dq`. Projects saved with it would replay to other issues (decision D-47).

### 3.39 Decision D-50 (R2): a site's operating hours come from the run signals of its equipment

**Context.** A measurement is a snapshot, and the reconciliation counts it for the share of the period its site operated (FR-MET-05, decision D-36). Until now that share came only from a column of hours. A historian holds no such column (decisions D-46 and D-49): it holds the run status of each compressor, often written only when it changes, or its speed or power every few minutes. Making hours of those was left to a spreadsheet, where it is easy to get wrong:

- each row is counted as the same length of time, though a status kept on change is written only when it changes;
- the hours of two compressors are added up, though the site operated once;
- a lost link, an empty cell or a record that ends in October is taken for stopped, or for running, and nobody is told.

US EPA asks for such hours by themselves: for each centrifugal and reciprocating compressor, the hours of the year in operating mode, in standby pressurized mode and in not operating depressurized mode (40 CFR 98.236(o)(1) and (p)(1)).

A methane role could also name only columns read from the file (decision D-35). A site found by a join with a tag list, or a time read in its time zone (decision D-43), was of no use to a reconciliation until the data had been exported and imported again. R2 asks for operating hours for the annualisation of methane.

**Decision.**

- **Methane roles name columns that steps make.** A role names any column of the dataset's working stage, read from the file or made by a step: a site joined from a tag list, a power converted to another unit, a time read in its zone. What a role names cannot be taken away under it. Removing or reverting a step that made such a column is refused, with the fix to change the role first: "Removing step s2 would remove column Site, which the methane role of dataset ds9 names." A role that names a column since gone cannot be put back by a revert.
- **A run signal, in place of hours (protocol 0.48).** Operating data give a column of hours or a run signal, not both. `MethaneRole.signal = { column, equipment, condition }`; a role without one leaves the member out, so a project saved before opens to the same state. Every row is then one reading, taken at the time in the role's time column, which a run signal needs.
  - `column` holds the readings: run statuses, or numbers such as a speed or a power.
  - `equipment` is the column that names the equipment each reading is of, by text or whole numbers, or null when the readings are of the site itself.
  - `condition` says what a reading means. For statuses it is `{ test: 'states', running, stopped }`, the states that mean running and those that mean stopped, at most 200 in all. Any other state, and an empty value, says neither. A status is text, a whole number or true and false, read as its text without the spaces around it, and its letter case matters.
  - For numbers, `condition` is `{ test, value, unit }`, its test `above`, `at-least`, `below` or `at-most`. A number that meets it says running, and any other says stopped.
  - A threshold keeps the unit it was given in. When the column's unit is changed later, the reconciliation does not use the dataset and says why: "Column Power is in MW, and its threshold is in kW."
- **How long a reading counts.** Both engines work it out in whole milliseconds, so every sum is exact whatever the order it is made in (`src/methane/signals.ts`, `run_signals.rs`).
  - The readings of one piece of equipment at a site are one series in the order of their times, whichever datasets they are in.
  - A reading holds until the series' next one, whatever that says, as in a time-weighted resample (decision D-45). The last holds for no time, as nothing says how long it lasted, and a date's holds for its day at most.
  - Only the part inside the period counts. So the last reading before the period says what the equipment did when it began, and the first one after it says until when the last one inside held.
  - Of several readings at one time the last holds, in the order of the datasets and their rows.
  - Readings that name no equipment are of the site itself. Their datasets are one series when each one's readings end by the time the next one's start, as the monthly files of one record do. Otherwise each is a series of its own, as the records of two compressors are.
- **A site's hours.** A site runs while any of its equipment runs, and is stopped while all of it is known to be stopped. The rest of the period is not known.
  - The site's operating hours are the hours its rows give, if any, and the time its run signals say it ran.
  - The hours not known are shown beside them. They do not count as operating, and nothing is scaled up to fill them. The measured rate is then the least the readings support, and the rate as if the site had operated all the period, which is shown with it, the most.
  - A site whose readings never say anything gets no hours from them. With no hours from rows either, it counts as operating all the period, as a site with no operating data does, and the whole period shows as not known.
  - Equipment none of whose readings lies in the period or holds into it counts for nothing.
- **Every row has a reason (FR-MET-10).** A reading is left out when it names no site, has no time, names no equipment though the role has a column for it (`no-equipment`), neither lies in the period nor holds into it, or gives way to another at the same time (`same-time`). Every other reading is counted, whatever it says.
- **The states to choose from (protocol 0.48).** `getColumnStates(datasetId, columnId)` gives `{ states, count, empty }` for a column of the working stage that holds text, whole numbers or true and false: its different values as states, each with its rows, those with the most rows first, at most 200 of them and none longer than 200 characters; how many there are, counted up to 10,000; and the rows with no value.
- **The role dialog.** Methane › Dataset role… asks where operating hours come from, a column of hours or readings that say when equipment ran, and starts from the one the dataset seems to have. For readings it shows a threshold in the column's unit, or a table of the column's states, each with its rows and what it means: running, not running or not known.
  - Common words for a machine that runs, or that does not, start with that meaning. Letter case, spaces, hyphens and underscores are set aside: `RUN`, `On`, `Started`, `In operation`, `true` and `1` mean running; `STOP`, `Off`, `Standby`, `Tripped`, `Out of service`, `false` and `0` mean not running.
  - Every other state starts as not known and is the user's to decide: words that can be about a valve, a breaker or a link (open, closed, online, offline), words that differ between machines (idle), and any others, such as `COMM FAIL`.
- **Shown wherever the hours are.**
  - The Reconciliation view gives the hours not known under each site's operating hours (`unknownHours`).
  - A site's rows gain `signals`: the hours any of its equipment ran and the hours not known, and for each dataset and piece of equipment its hours running and not running, its readings, and the longest time one of them holds with its row. A lost link that left no reading shows there, as a status that holds for months.
  - The report gives the hours not known by site, and a Run signals table says how each dataset was read. The workbook's Sites and Datasets sheets hold the same.
  - A rows file gives each reading the hours of the period it holds for, and whether it said running, not running or neither. The manifest gives each dataset's `runSignal = { column, time, equipment, condition }`, its columns by name. A verifier can work the hours out again from the package alone.
- **Register of calculation methods 2026.7.** Release 2026.7 of the register (decision D-42) adds *Operating hours from run signals* to the methane category, with its sources and three cases worked out by hand: a status kept on change with a state the role does not name, the speeds of two compressors, and two files of one site's record. Both engines run them (`site_run_time`). The reconciliation's formula now names both kinds of operating hours.

**Consequences.**

- The messy-file library holds `csv_run_status_on_change.csv`, made by the generator: the run statuses of three compressors at two stations over 2026, a row only when one changed, with a lost link, trips, two statuses at one time, a change with no status and a record that ends in October. Over 2026 North ran for 8,708.5 h, less than the 9,456 h of its two compressors added up, and 48 h are not known. South ran for 4,428 h, and 1,878 h are not known.
- The parity suite compares the two engines on eleven files written for it:
  - the states of eleven columns, some refused for their type and one with more different values than are counted;
  - 48 roles that do not fit, each refused with the same words;
  - statuses of one compressor in two files, records of a site in two files that follow one another and in two that overlap, a power held to a threshold, hours from rows beside a run signal, and 3,000 readings of a historian to the millisecond whose sites a join names;
  - the reconciliation, every site's rows and the verifier package, and all three again after an edit, excluded rows and a changed unit;
  - the refusal to remove or revert the join while the role names its column;
  - the two project files, which either engine opens to the same roles and hours.
- The browser tests run in both editions: statuses kept on change, from the role dialog to the reconciliation, a site's rows and the verifier package; and a power held to a threshold in a column a step made, which then cannot be removed.
- `tests/oracle/check_methane.py`, which shares no code with either engine, works out from a verifier package alone how long each reading holds and each site's hours, by cutting the period at every reading and asking what each piece of equipment did in each part. It finds the same as the package says.
- The accessibility test also checks the dialog's table of states and a site's run signals.
- The methane dialogs now send a number that cannot be read as it was typed, so either edition refuses it with the engine's words. The reconciliation settings and the technology dialog sent it as a value the desktop edition cannot pass to its engine, and the user was told about that instead.
- The template holds 75 more messages: the dialog's and the views', the engines' refusals, the two new reasons a row is left out, and the register's texts for its new method.

**Rejected.**

- Making it a step: a resample that counts the hours a condition held, whose result a role would read as a column of hours. Its rows would be hours for each compressor, which count a site twice while two of them run, and the hours not known would be lost on the way.
- Adding up the hours of a site's equipment. Two compressors running together would give a site more hours than the period has.
- Counting time that is not known as operating or as stopped, or scaling the hours known up to the whole period. Each is an assumption the user would not see.
- A list of the states that say nothing, with every state in no list read as stopped. A state first seen next year would count as stopped without anyone having said so.
- Always joining the records of a site that name no equipment, or never. Always would mix two compressors' records into one that changes at every reading. Never would leave each stop of a record kept in monthly files as not known, as the other months' files say nothing of it.
- Setting a piece of equipment aside before its first reading and after its last. The site would be known to be stopped while nothing is known of one of its compressors.
- A longest time a reading may hold. A status kept on change may rightly hold for months, and no one limit fits both it and a speed read every minute. The longest hold of each piece of equipment is shown instead.
- Reading the quality of each reading (decision D-49) in the run signal. The checks flag the readings their source marked bad, and the user decides: a row left out lets the reading before it hold on, and a value emptied says nothing until the next one.
- Reading a threshold in whatever unit the column has now. A threshold of 100 would come to mean something else without a word.
- Giving each source its own compressor's hours. The share of the period is a site's, as the comparison is (decision D-36). It can come later.

### 3.40 Decision D-51 (R2): a comparison pairs columns whatever each side names them, and compares their values within a tolerance

**Context.** R2 asks for a comparison of what the historian holds with what accounting reported. The volume reported for a meter and a gas day should be the gas its readings show, and somebody checks each month that it is. The comparison of decision D-19 could not help:

- it matched rows only by key columns of one name, and a resample's `Period` is accounting's `Gas day`;
- it compared columns of one name, cell by cell, so 812 Mscf against 810 is a difference, and so is every other day;
- it said that two values differ, but not by how much, nor what a month of them comes to.

So the check is made in a spreadsheet, where it goes wrong without a word. A unit is converted by hand. A day that lost half of its readings is compared as a whole one. The mean of the daily percentages passes for the month's. A month looks wrong only because one side names each gas day by the date it ends on.

A regulator shows how such a difference is taken. Directive 017 of the Alberta Energy Regulator (*Measurement Requirements for Oil and Gas Operations*, 28 September 2026) works it out as a percentage of the value compared with (section 11.2.1.1). It asks for a gas volume worked out from a substitute gas analysis to be amended when it is in error by more than 20 10³ m³ and by more than 2.0 per cent of the volume first reported (section 4.3.3.3), so two limits apply together. It accepts metering differences of up to ±5.0 per cent of the total inlet or receipt volume (section 3.2.2).

**Decision.**

- **Key columns in pairs (protocol 0.49).** A key names a column of each side, `{ left, right }`, or one name for a column both sides name alike. The two must hold the same kind of value: text, numbers, true and false, or dates and times. Where one side holds dates and the other times, a date stands for midnight UTC of that day. A comparison cell by cell can use such keys too.
- **Values in pairs, each with its tolerance (protocol 0.49).** `CompareRequest.values` names number columns in pairs, `{ left, right, tolerance: { amount, percent } }`, which are compared in place of every column both sides have. The unit registry converts the left's values to the right's unit. The difference is the left's value less the right's, and its percentage is of the right's. So what is checked goes on the left, and what it is checked against on the right.
- **A difference counts only beyond every limit given.** Two values agree when they differ by no more than the amount, or by no more than the percentage of the right's value. A small volume may then be out by a large percentage, and a large one by a large amount. A value exactly at a limit agrees. Each limit is widened by 10⁻¹² of the larger value, because in doubles 1.1 less 1 is 0.10000000000000009.
- **No tolerance is assumed.** A pair without one is refused. What is allowed comes from a contract, a regulation or the uncertainty of the meters, and only the analyst knows which.
- **What cannot be compared is refused with its fix.** The usual slip is a rate against an amount: "Flow is a rate in MMscf/d on the left and Volume an amount in Mscf on the right, so their values cannot be compared." The fix names the step that is missing: "Resample the left with the total over time of Flow, and compare the total." A unit on one side only, two units the registry does not convert, a column without numbers and a pair named twice are refused as well.
- **What the rows say together.** `Comparison.values` gives a tally of each pair, and `Comparison.groups` gives the same for each value of each key column, such as each meter and each day. A tally holds:
  - the rows with a value on both sides, how many of them agree, and how many have a value for only part of their time;
  - over those rows, the left, the right, their difference and its percentage. Volumes, masses, energies and times are added up. Any other quantity is averaged, as pressures do not add up. The percentage is of the sums, not the mean of the rows' percentages, in which a day almost shut in would weigh as much as a full one;
  - the rows with a value on one side only, counted, and amounts added up, apart. A day never reported is then seen, and is not part of the difference.
- **Totals within a tolerance.** With `totals`, each side first becomes one row per key group, and the tolerance applies to the sums, as a limit on a month's volume does. Rates and pressures do not add up to a total, and are refused there. Lengths and areas do.
- **Why a value differs.** The output of a resample says what is behind its values. When it also gives the hours with a value (decision D-45), a difference says how many there are: "On the left, 17.5 of the 23 hours have a value." It also says when a period has no reading of its own. An edit gives its entry and its reason, as before.
- **Days named by the date they end on.** When exactly one key column holds dates on both sides, the rows are also matched with the left's days moved one day earlier and one day later. When that agrees clearly better, the summary says so: "with the left's days moved one day later, 30 of 31 agree. One side may name a day by the date it ends on." Clearly better means that more rows agree, that a larger share of those compared agree, and that they lie at less than half the mean difference. The days themselves are not moved.
- **One answer in both engines.** Both take the rows in one order, so their sums reach the same doubles (`src/engine/compared-values.ts`, `compared_values.rs`). Both now name the same protocol version, which the parity suite checks. The native engine still named 0.3, though it had every call added since.
- **The view.** Review › Compare… asks whether to compare every column or chosen values, and suggests the pairs of both. The tolerance is left for the analyst to give. Section 15 describes the view.
- **Register of calculation methods 2026.8.** Release 2026.8 of the register (decision D-42) adds *Values compared within a tolerance* in a ninth category, comparison, with its sources and seven cases: the percentages the directive prints; volumes at both limits and beyond them; metering differences at ±5 per cent, which cancel when added up; a limit in double precision, and a value against zero; pressures as means; days named by the date they end on; and steady values, which point to no move. Both engines run them (`compare_values`).

**Consequences.**

- The messy-file library holds `csv_historian_gas_meters.csv` and `csv_accounting_gas_days.csv`, made by the generator: the flow of two meters as their historian exports it, and the volumes accounting reported for them by gas day. Within 1 %, 11 of the 15 volumes that both have agree. The other four are both meters on the first gas day, which the historian's file holds only in part, FT-101 on 28 March, when its link was lost for 5.5 of the day's 23 hours, and FT-102 on 30 March, whose volume has two digits exchanged. A volume that was never reported shows as only on the left.
- The parity suite compares the two engines on:
  - these two files either way round, row by row and as totals per meter, per day, per both and in all;
  - days named by the date they end on, either way, and dates against times;
  - three pairs at once, with depths converted from metres to feet;
  - two columns of one dataset as the same rows, one of them edited, and the rows a filter leaves out;
  - 1,300 rows, more than the differences and the groups listed;
  - 36 requests that are refused, each with the same words.
- The browser tests run in both editions, from the historian's readings through their volumes per gas day to every figure of the comparison, then the totals per meter within 5 % or 20 Mscf. The refusal without a tolerance is among them.
- The accessibility test also checks the values chosen and what the comparison says of them, in both themes and in a narrow window. Its wide tables scroll in regions of their own that take the focus, as those of the methane views do.
- The template holds 105 more messages: the view's, the engines' refusals, summary lines and reasons, and the register's texts for its new method.

**Rejected.**

- A tolerance to start from, such as 1 %. No one limit is right for every meter, and a difference passed by a limit nobody chose would look checked.
- A difference that counts beyond either limit. Every small volume would then differ by its percentage, and every large one by its amount.
- A percentage of the left, or of the mean of the two. The directive takes it of the value compared with. A percentage of the mean is of neither side's figure.
- Turning a rate into an amount in the comparison itself. How long each reading holds is a choice, which a resample shows and records (decision D-45).
- Moving the days without being asked. The engine cannot know which side is wrong, and a system that books each gas day a day late is a thing this check is there to find. Matching each day with the next on request can come later.
- Keys that nearly match, such as `FT-101` with `FT101`. A wrong match would pass for a difference in the volume.
- Recording a comparison in the project. It changes nothing, so it has nothing to record (decision D-19).
- A check in a rule-pack. A data check reads one dataset, and how far two may differ is the analyst's to say.

### 3.41 Decision D-52 (R2): a daily or monthly report says how each value adds up, fills nothing in and is written as a workbook to work with

**Context.** The last item of R2 is a report of each day and each month, ready for Excel. A production engineer has the data by now: a row for each well and day, checked and corrected. What is sent on each morning is something else: the field's day, how it changed since the day before, and the month to date, by well and in all. The Excel profile writes the rows as they are, so the report is put together from them by hand, where it goes wrong without a word:

- a well without a row is missing from the total, which only looks lower;
- a pressure is added up, or a rate is added up over the days as if each lasted one unit of its time;
- a day with half of its readings passes for a whole one, and a value corrected by hand for a metered one;
- values are rounded, and then added up;
- the totals stand under the data, so a filter or a pivot table counts them again.

Directive 017 of the Alberta Energy Regulator (*Measurement Requirements for Oil and Gas Operations*, 28 September 2026) says what such reports hold for gas metered electronically (section 4.3.6, EFM Reports). A daily report has the meter, its flow of the day with flags on what was estimated, and the hours on production or of flow; the day's average pressures and temperature are one form of the audit trail it asks for. A monthly report has the flow of the month, flags on any change made to the volumes, and the total hours. Section 6.3.2 has volumes determined to two decimal places added up before the total is rounded.

**Decision.**

- **A report of a dataset's output (protocol 0.50).** `productionReport` is a job that takes `ReportSettings`: a day or a month (the last one with a row, unless another is named), the date column, the columns that name each series, such as the well, and up to 30 number columns with how each adds up. It reads the output, so filters, exclusions, conversions and calculated columns count. It changes nothing and is not recorded in the log.
- **How a value adds up is said, never guessed by the engine.**
  - `total`: added up over the series and over the days, for volumes, masses, energies, hours, lengths, areas and numbers without a known unit. A total of pressures is refused, with the mean as the way out.
  - `mean`: the mean over the series and over the days, for a pressure or a temperature. It is of the days with a value, each counted once.
  - `last`: over the days, the last day's, for a stock or a counter.
- **A rate makes an amount.** The total of a rate adds up over the series as it is, and over the days as the amount it makes: MMscf for MMscf/d. A day counts for its hours, 23 or 25 when the clocks change. Where the readings were resampled by the day, it counts for the hours with a value only, whether or not the resample gave those hours as a column (decision D-45).
- **One row for each series and day.** Times of the day, a resample by anything but the day, and two rows of a well on one day are refused, each with its fix. Rows without a date are left out and counted.
- **What each period covers.** A daily report gives the day, the day before, the change and the month to date, from the first of the month. The day before the first of a month is the last day of the month before. A monthly report gives the whole month, with its total, its mean per day and its last day. The days that a month in progress has not reached are missing days like any other.
- **Nothing is filled in.** A missing row or value is left out of the sums, counted and noted. A report lists every series with a row on or before its last day, so a well that stopped reporting stands there with no value. The notes say, for each series and value: no row, no value, only part of the day's hours with a value, no reading of its own on the day, or changed by hand and in which entry. Days in a row with the same note are one note.
- **Full values, rounded only to be shown.** Everything is added up as it is. Each value is shown with the fewest decimals, up to three, that show all of its numbers as they are, or else with six significant digits of the largest. A mean has one decimal more.
- **A workbook to work with (FR-EXP-02).** The new `production-report` profile writes `daily-report-<day>.xlsx` or `monthly-report-<month>.xlsx`; section 10.1 lists its sheets. Each has one header row with units, one kind of value in a column, no merged cells and no formulas, and holds the full values. Totals are on the Summary alone, so nothing counts them twice. The export makes the report again, never from what the screen showed earlier.
- **The totals are checked in the file itself.** The new read-back check RB-REPORT-TOTALS adds up the cells of the finished file, over the series and over the days, and compares the sums with the totals beside them. A total that its own cells do not come to fails the export.
- **The view.** Reports › Daily or monthly report… opens a view for the dataset with a proposal made from its columns. Section 15 describes it.
- **One answer in both engines.** Both add up in one order, so their sums reach the same doubles, and both write the same bytes (`src/engine/report.ts`, `src/export/report-workbook.ts`; `production_report.rs`, `report_workbook.rs`).
- **Register of calculation methods 2026.9.** Release 2026.9 of the register (decision D-42) adds *Daily and monthly totals and means* in a tenth category, reports, with its sources and six cases: the directive's own worked month of a battery's gas (figure 4.12); volumes totalled before the total is rounded; a day with its month to date, where a well has no row; rates per day and per hour; readings that cover part of a day; and the first day of a month, with stocks and sales. A dataset case may now expect the figures of a report. The case of readings that cover part of a day found a defect before the release: a rate counted for the whole day unless the resample gave the hours too.
- **One text for a number halfway between two.** A double can be as near to two shortest decimal numbers. Section 9.4 asks for the one with the even last digit, as ECMAScript and Python write it, and the native engine wrote the greater. Readings kept in 32 bits are often such numbers: of those between 0 and 100, the two engines wrote about 3 in 100 differently. A project the native edition saved with them therefore opened read-only in the browser. The native engine now writes the even digit. Both engines still recognise the digests and the log hashes that earlier native builds saved, so those projects open as before, and now in the browser too.

**Consequences.**

- The tests' example is a workbook the library already had, `xlsx_daily_reports_month.xlsx`: a sheet for each day of six wells. Its own Summary sheet, written by the generator, confirms the month to date.
- The parity suite compares the two engines, figures, notes, words and workbooks byte for byte, on that month with edits, an exclusion and another well; on a historian's readings by gas day, with the day the clocks change; on stocks, counters and rates over the turn of a month; on more series and notes than an answer lists; on 30 generated datasets; and on each request that is refused.
- A Python reader apart from both engines (`tests/oracle/check_report.py`) checks the packages the browser tests export. It works every total and mean out again from the field's own file.
- The template holds 145 more messages: the view's, the engines' refusals and notes, and the register's texts for its new method.
- Building the view showed older defects, now mended:
  - a new project's Export centre still offered the package of the project before it, for a dataset with the same ID. Packages and reports are now kept for each project;
  - the README of the native engine's packages listed no data files, and said how many substitutions there were but not which;
  - a recipe's list of export profiles lacked the Power BI and Tableau profile;
  - the calendar button of a date field did not follow the theme (`color-scheme`), and could not be seen in the dark one.
- What a report does not say: an excluded row is counted on the Report sheet and listed in the log, but no note tells its day; and edits made to a dataset that was joined in are not noted. Excel has no dates before 1900, so a report of such a day is made and its workbook is refused.

**Rejected.**

- A company's own layout, or templates of one. Every company has another, and a sheet of plain columns can feed any of them. They can come later, on top of these sheets.
- Formulas for the totals. A workbook without formulas holds what was checked, and nothing in it changes when it is opened (section 12). The cells behind each total are there to add up.
- Rows of totals within the sheets of data. A filter or a pivot table would count them again.
- Filling a missing day with the day before's value or with a mean. An estimate is a decision, so it is made in the data as an edit with its reason, which the report then notes.
- A month-to-date mean weighted by hours, or by volume. Which weight is right depends on the value and the contract. The plain mean says what it is.
- Charts in the workbook. The figures are what is sent on, and Excel can draw any of these sheets.
- The month before beside a month. Months differ in length, so the difference says little, and a second report gives it.
- The comparison with accounting (decision D-51) inside the report. It is of two datasets, with a tolerance that is the analyst's to choose, and has a view of its own.
- The report's settings in a recipe. A recipe keeps the profile, and the form proposes the rest from the columns it finds.

### 3.42 Decision D-53 (R3): a gas's properties are calculated from its composition by ISO 6976, at reference temperatures that are chosen or taken from the conventions

**Context.** Gas and LNG are sold by their energy. How much energy a volume, a mass or a mole of gas holds follows from its composition, and so do its density and the Wobbe index that burners and terminals are set for. R3 starts here, because the energy of a cargo needs the calorific value of its LNG. ISO 6976 is the method contracts name. Its sums are short. What goes wrong is around them:

- a calorific value is quoted without its reference temperatures, or compared with one at others. The gas of the standard's own example 3 has 39.73 MJ/m³ at 15/15 °C and 41.89 MJ/m³ at 25/0 °C, 5.4 % more;
- a composition by mass, or percentages mixed with parts per million, goes into sums over mole fractions;
- a calibration, or an analysis with a peak lost, gives a number like any other, because scaling to 100 % hides what is missing;
- a peak of several components, such as C6+, is taken for hexane without a word.

The product specification asks R3 for an independent check of such values, not for a custody-transfer system, and for the sign-off of an LNG metering expert. That review has not taken place, so the method is not called validated.

**Decision.**

- **A step that adds columns (protocol 0.51).** `gas_properties` gives each column of the composition its component and adds up to 13 columns, one for each property: the gross and net calorific value by volume, by mass and by mole, the gross and net Wobbe index, the density, the relative density, the molar mass, the compression factor and the total of the components. It is a working step as a calculated column is (decision D-21), so checks, later steps, filters, recipes and exports see its columns. `listGasComponents` gives the components a step may name.
- **The method is ISO 6976:2016.** The shares are divided by their total. Molar mass and gross calorific value by mole are sums over the components. The net value is lower by the heat of vaporisation of the water that forms. The compression factor comes from the standard's summation factors, and gives the real volume of a mole at 101.325 kPa. The values by mass and by volume, the densities and the Wobbe index follow from these. The register of methods has the formula in full (decision D-42).
- **The component data are one file, read by both engines.** `src/gas/components-2026.1.json` holds 28 of the standard's 60 components, those that natural gas and LNG are analysed for: names, formulas, molar masses, summation factors at the four metering temperatures and calorific values at the five combustion temperatures. A released file is never edited. Each step's entry in the log records the file's version and SHA-256.
- **How far the data are confirmed.** The full standard was not at hand, only the preview its publisher gives away. The values were read from two published transcriptions of its tables, the R package ISO6976.2016 on CRAN and the process simulator NeqSim. Only the numbers were taken, no code.
  - For the hydrocarbons from methane to decane, nitrogen and carbon dioxide the two agree, but for isobutane's factor at 60 °F. NeqSim's 0.177 does not lie between the values at 15 °C and 20 °C, and the package's 0.1717 does. For the other components NeqSim still has the values of the 1995 edition, so those rest on the package and on what follows.
  - The technical report ISO/TR 29922:2017 prints 236 figures worked out from the data. Calculated again, all but two come to the last digit printed, and those two are one unit of it away. Its other tables and examples confirm summation factors, the heat of vaporisation of water and the molar mass of air.
  - The LNG handbook of the importers' group GIIGNL gives molar masses and calorific values at 15 °C for the components of LNG. They are the same.
  - Read from one transcription only: the summation factors of benzene and toluene, those of water at 0 °C and 20 °C, and those of hydrogen and helium at 60 °F and 20 °C. The register says so, and the dialog asks for a check against the user's own copy of the standard.
- **Reference temperatures are chosen or taken from the conventions, never assumed (FR-CNV-01, FR-CNV-03).** The form starts with the combustion and metering temperatures the dataset works to, its contract's or else the project's, and with none where they set none.
  - The names it gives the new columns state them, combustion before metering, as in `GCV 15/15 °C`. The units state the conditions of the volume: MJ/Sm3 at 15 °C, MJ/Nm3 at 0 °C, MJ/m3_20C at 20 °C and Btu/scf at 60 °F.
  - A step at other temperatures than the conventions set is refused. So is a change that would leave a step behind at other temperatures, whether of the project's conventions, of a contract or of the contract a dataset is under, and so is taking such a change back. That refusal names the step and its dataset.
  - 60 °F is exactly 15 5/9 °C, and 14.696 psia counts as 101.325 kPa, as the standard says.
- **A composition is read by mole.** A column is in %, fraction or ppm, or has no unit and the step says what such columns hold. A column whose name or header says mass or weight is refused. One that says volume is read as mole fractions, and the step names it: the two are the same for an ideal gas, and nearly so for a real one.
- **What stands for C6+ is the user's to say.** The form proposes a component for each header that names exactly one, such as `CH4 mol%`, `n-Butane (nC4)` or `iC5`. It proposes none for `C6+` or `O2+Ar`, which are several, nor for `C4`, which does not say which isomer. The standard leaves the choice for C6+ to its user as well. Several columns may hold one component, since the standard counts the isomers of heptane and of heavier alkanes with the normal one.
- **A row that is not the composition of a gas gets no properties.** That is a row whose total differs from 100 % by more than the tolerance, a row with a negative share, and a row without any share. The tolerance is 1 mol% unless it is changed, which is the range the GIIGNL handbook gives for a total before scaling, and 5 mol% at most. Within it the shares are scaled to 100 %. An empty cell, and a value below a detection limit, count as none of their component. A gas whose compression factor is 0.9 or less gets no values by volume, because the standard gives none there.
- **The step says what it made of the rows.** The preview, the result and the entry in the log hold:
  - how many rows have properties, and how many have none for each reason;
  - the first row whose total is out of range, with that total, and how far the totals of the rest differ from 100 % at most;
  - how many empty cells were read as none, how many rows have no values by volume, and which columns state volume fractions.

  The total can be a column of its own, to sort and filter by. A step that would give no row any property is refused with what the first row adds up to, because then its columns or their units are not what the step takes them for.
- **Units of their own for calorific values (unit release 2026.2).** `registry-2026.2.json` has 104 units, 27 of them new, and `quantities-2026.2.json` 27 quantities, six of them new: the calorific value by mass, by volume, by standard volume and by mole, the density of a gas at standard conditions, and the molar mass. The reference conditions of 20 °C (GOST 2939) join those of 0 °C, 15 °C and 60 °F, for standard volumes and as a convention. A calorific value by volume or a density at one set of conditions is not converted to another, nor to or from a unit that states none, because how much gas a volume holds changes by an amount that depends on the gas. The rule that one calculation does not mix standard conditions (decision D-23) now covers them, so a volume at 0 °C is not multiplied by a calorific value at 15 °C.
- **A new release of the units changes no earlier project.** `GCV (MJ/m3)` named no unit to release 2026.1 and names one to 2026.2. The columns a project was saved with must not change by that, or its digests would no longer match (section 9.4).
  - The entry of an import has always kept the columns as they were read. The entry of a changed reading setting, such as another decimal separator, and that of its revert did not: opening the project planned the columns again. They now keep them too.
  - An entry from before this decision holds no plan, so its columns are planned by the unit names of release 2026.1.
  - The checks that read a unit in a cell keep to the first release's names, because every pack so far was made with those.
- **Register of calculation methods 2026.10.** Release 2026.10 of the register adds *Calorific value, density and Wobbe index of a gas from its composition* in an eleventh category, gas, with eight cases: the three worked examples of the standard's Annex D, the third at two pairs of temperatures; the LNG of the GIIGNL handbook; and three of the rules above. It adds two cases to the conversion of units. A dataset case may now have a tolerance for each column, because the figures of one example are printed to different numbers of digits.
- **One answer in both engines.** Each sum runs over the components in the order of the data, whatever the order of the columns, and uses only + − × ÷ and √. So both engines give the same bits (`src/gas/properties.ts`; `gas.rs`). The native engine works each row out once, whatever the number of properties.

**Consequences.**

- Both engines give all 25 figures of the published examples among the cases to the last digit printed, at 15/15 °C, 25/0 °C and 60/60 °F.
- The tests' example is `csv_gas_chromatograph_hours.csv`, a day of a chromatograph's hourly analyses with the calorific value its own data system prints. The file's generator works that value out by a calculation of its own. In 20 of the 24 hours the step comes to it in its last decimal. The other four have no properties, and the notes say why: a calibration, an ethane peak lost, a nitrogen peak below the baseline, and a sample at low pressure. For the lost peak the analyser had printed a value 1.4 MJ/m³ too low, and for the nitrogen one 0.3 MJ/m³ too high.
- The parity suite compares the engines at all 20 pairs of reference temperatures, with edits, exclusions, later steps, exports, recipes, conventions, contracts, their reverts and each other's project files; on 60 generated datasets; and on 66 refusals. Projects saved by the build before this one open in both engines with every check passing.
- On 100,000 rows with 13 components and all 13 properties, a preview takes about 0.2 s in the TypeScript engine and 0.14 s in the native one.
- The template holds 155 more messages: the dialog's, the engines' refusals and descriptions, the names of the components and of the new quantities, and the register's texts for its new method.
- What it does not do yet:
  - the standard's uncertainties (Annex B) are not calculated;
  - only the 2016 edition is offered, and a contract that names an earlier one expects other figures;
  - 32 components of the standard are not in the data, and a step cannot name them;
  - the gas counts as dry unless water is one of its components;
  - a unit does not state the combustion temperature, only the column's name and the step do;
  - the lineage of a cell shows the column of the first component only, and a volume times a calorific value has no unit yet (both limits of decision D-21). The energy of a cargo is the next task of R3.

**Rejected.**

- Reference temperatures to start from, such as 15/15 °C or a region's usual ones. The wrong pair gives a value that looks right and is several per cent out.
- Converting a calorific value from one pair of reference temperatures to another by a typical factor. With the composition the value is calculated again, and without it the factor is a guess about the gas.
- Turning a composition by mass into moles on the way. It would be a second calculation that hangs on one word of a header. It can come as a choice of its own.
- Taking C6+ for hexane, or splitting it by a usual ratio. What stands for it is agreed in a contract or comes from an extended analysis, and the calorific value depends on it.
- Scaling every row to 100 %, or giving a row outside the tolerance its values with a warning. A value that is there gets used.
- A rule in the generic pack for the total of a composition. It would have to know which columns make one. The step does, says which rows do not add up, and can give the total as a column.
- Units that state the combustion temperature. The units of calorific value would be five times as many, for something the column's name says.

### 3.43 Decision D-54 (R3): the energy of an LNG cargo is calculated again from its volume, its quality and the gas that took its place, and compared with the energy stated

**Context.** An LNG cargo is paid for by its energy. The custody-transfer handbook of the importers' group GIIGNL gives the general formula: volume × density × calorific value, less the energy of the gas that takes the place of the LNG in the tanks, and with the gas that the ship's engine room burned meanwhile added when loading and taken off when unloading. A terminal's register or a certificate states these values side by side, and a wrong one looks like any other. The tests' register has four wrong ones among its 16 cargoes:

- the density of the LNG as it was loaded, 2.4 K colder than when it was unloaded, makes the energy 0.73 % too high;
- a calorific value at 25 °C, where the register says 15 °C, makes it 0.10 % too low;
- the displaced gas left in makes it 0.37 % too high;
- an energy in MWh, in a column of MMBtu, is 71 % too low.

On a cargo of 3.3 million MMBtu, 0.1 % is 3,300 MMBtu. The product specification asks R3 for this recalculation, with displaced vapour and engine-room gas and with explicit conventions, as an independent check and not as the official custody-transfer system. It also asks for the sign-off of an LNG metering expert. That review has not taken place, so neither new method is called validated.

**Decision.**

- **A step that adds columns (protocol 0.52).** `lng_energy` reads one cargo or parcel to a row and adds up to 11 columns: the energy delivered; how far the stated energy is from it, in % and in the unit of the energies; the density and the calorific value, and how far the stated ones are from them, in %; the volume transferred; the mass of the LNG; and the energies of the LNG and of the displaced gas. It is a working step, as gas properties are (decision D-53), so checks, later steps, filters, recipes, reports and exports see its columns.
- **Where each value comes from is chosen.** Settings that would give one value in two ways are refused, and so is a column in a unit of another quantity.
  - The volume is a column of what was transferred, or the change between the volumes on board before and after.
  - The density and the calorific value both come from the composition and the temperature of the LNG, or both from columns that state them.
  - The energy of the displaced gas is a column, or follows from the gas's temperature and pressure, or is not deducted. The gas is taken as pure methane or as in equilibrium with the LNG: the LNG's nitrogen × 23, methane × 1 and ethane × 0.005, which is the handbook's rule. A gauge pressure is refused without a column of the atmospheric pressure, which is then added.
  - The energy of the gas to the engine room is a column, or there is none.
- **The density follows the revised Klosek-McKinley method of ISO 6578.** A mole of LNG holds the sum of its components' molar volumes at its temperature, less a correction that depends on the temperature, the molar mass, the methane and the nitrogen. The molar mass and the calorific value are those of ISO 6976:2016, from the component data of decision D-53. The register of methods has the formula in full (decision D-42).
- **The tables are one file, read by both engines.** `src/gas/lng-density-2026.1.json` holds the molar volumes from 90 K to 116 K in steps of 2 K, the two tables of correction factors, the limits of the method and the ratios of the gas in equilibrium. As the handbook has it, neopentane and n-hexane take the molar volume of isopentane, and inert gases other than nitrogen (carbon dioxide, argon and helium) that of nitrogen. A step that names any other component is refused. A released file is never edited. The log entry of each step records the version and the SHA-256 of this file and of the component data.
- **How far the tables are confirmed.** ISO 6578 was at hand only in the public previews of its 1991, 2017 and 2025 editions.
  - The tables were read from Technical Note 1030 of the National Bureau of Standards (1980), where the method was published and from which the standard's tables come.
  - Those from 105 K to 116 K were compared one by one with the tables of the standard's 2017 edition as the handbook quotes them, and those from 100 K also with the handbook's extended tables. One value differs. The first correction factor at 110 K and 17 kg/kmol is 0.180 × 10⁻³ in the report's table, in the standard and in the handbook's worked example, and 0.190 × 10⁻³ in the report's program and in the extended table. The first is used. The other would change a density by 0.024 % at most.
  - The report prints how far 31 measured densities are from the method. Calculated again, all 31 come to within 0.01 % of what it prints. Thirteen of the 31 lie within the method's limits, from 0.03 % below the calculated density to 0.14 % above it. The handbook gives the uncertainty of the method as ±0.1 %.
  - The 2025 edition of the standard names no change to the method. The standard also has tables in steps of 5 °C. As an open-source program holds them, they give densities within 0.06 % of these, or 0.18 % where nitrogen comes close to 4 mol%.
- **LNG outside the limits gets no density and no energy.** The method takes LNG from 90 K to below 115 K, with more than 60 mol% of methane and less than 4 mol% of butanes, 2 mol% of pentanes and hexane, and 4 mol% of nitrogen and other inert gases. Its molar mass has to be from 16 to 25 kg/kmol, as far as the tables go. The step names the limit that a row breaks and the row's value. A value that is at a limit but for the rounding of doubles is at it: −158.15 °C is 115 K, and outside.
- **A row that lacks something gets no energy, and the step says why.** The preview, the result and the entry in the log count the rows for each reason and describe the first: a value that is missing, or that cannot be; a volume on board that does not fall on unloading, or rise on loading; a composition that does not add up to 100 % within the tolerance; and LNG outside the limits. Two kinds of empty cell count as none, and are counted: a component, as in decision D-53, and the gas to the engine room. A step that would give no row an energy is refused, with the reason that most rows have.
- **What the contract settles is never assumed (FR-CNV-01, FR-CNV-03).** The form asks whether the LNG was loaded or unloaded, for the reference temperatures of combustion and metering, for what the displaced gas is taken as and for the unit of the energies: MMBtu, GJ, kWh or MWh. It starts with the temperatures and the unit of the conventions the dataset works to, and with none where they set none. As for gas properties, a step at other conventions is refused, and so is a change that would leave a step behind at others. A convention of kWh allows MWh, which is a thousand of them.
- **Stated values are compared, not judged.** A deviation is the stated value less the calculated one, in % of the calculated. The step says how many rows state an energy, what the stated and the calculated energies of those rows add up to, and which row deviates most. How much deviation is too much is the contract's to say.
- **Units (release 2026.3).** `registry-2026.3.json` has 115 units, 11 of them new: mbar and mbarg for the pressure of the gas; TJ, MWh, GWh and Gcal; and the calorific values by mass in GJ/kg, MWh/kg, MWh/t, MMBtu/kg and kcal/kg. It also reads `cbm` as m3 and `t/m3` as g/cm3. The names change no earlier project, because the log keeps the columns as they were read (decision D-53).
- **LNG is not a longitude.** `LNG temperature (°C)` was taken for a longitude, because `lng` abbreviates one and every value lies within ±180. An abbreviation of an axis (`lat`, `lon`, `long`) now counts only in a column without a unit, and `lng` only beside a column named for the latitude. A column named just `Cargo` or `Voyage`, whose values are mostly distinct, is taken for the identifier and marked as assumed. Without one, the register's rows had been checked as one time series, and 22 false spikes were found in it.
- **A gas step records the rounding of its totals.** Shares that add up to 101 % on paper can come to 101.00000000000001 in doubles, which a tolerance of 1 mol% refused. Both steps now allow for 10⁻¹⁰ mol% on top of the tolerance. A gas step in a project saved before this decision has to give what it gave then, or the project's digests would not match. So the engine writes the allowance into each new gas step as `rounding`, and compares a step that has none as before.
- **Register of calculation methods 2026.11.** It has 30 methods with 118 reference cases. Two methods are new: *Density of LNG from its composition and temperature*, with three cases, and *Energy of LNG delivered at custody transfer*, with eight. The conversion of units has a case for the new units.
- **One answer in both engines.** Each sum runs over the components in the order of the data and uses only + − × ÷, so both engines give the same bits (`src/gas/lng.ts`, `src/steps/lng.ts`; `lng.rs`, `lng_cargo.rs`, `lng_step.rs`). The conventions are compared in one place for both steps (`src/steps/conventions.ts`; `step_conventions.rs`). The native engine works each row out once, whatever the number of columns.

**Consequences.**

- The published examples come out as follows:
  - The handbook's cargo of 150,000 m³ has 3,701,736.18 GJ, to the digit. In MMBtu it has 14 more than the handbook's 3,508,555, because the handbook rounds the unit to 1,055.06 MJ there.
  - The example of ISO 6578:1991 delivers 1,153.015 × 10⁶ MJ, against the 1,153.0 × 10⁶ MJ printed.
  - The handbook's example of a density is 457.129 kg/m³, and the engines give 457.124. The handbook adds up a molar mass from the 1995 edition's values and rounds each volume on the way. With its own steps the calculation gives its figure to the last digit, 457.129241.
- The tests' example is `csv_lng_cargo_register.csv`, the 16 cargoes that a terminal took in over four months. The file's generator works the stated values out by a calculation of its own. Eight cargoes come to the stated energy to its last MMBtu, and the four wrong ones stand out by the deviations above. Four have no energy, and the notes say why: a volume not read, a composition that adds up to 103.6 %, LNG too warm for the method, and two volumes exchanged.
- The parity suite compares the engines in all four units, at all 20 pairs of reference temperatures, with edits, exclusions, later steps, exports, recipes, conventions, contracts and each other's project files; on 100 generated registers; and on 218 refusals.
- 35 projects saved by the build before this one, one of them with an analysis at the very edge of its tolerance, open in both engines with every check passing. The recorded rounding comes from this check: without it, that one project no longer matched its digests.
- On 100,000 cargoes with all 11 columns, a preview takes about 0.5 s in the TypeScript engine and 0.16 s in the native one.
- In a window 320 pixels wide, none of the 28 dialogs that a browser test now opens from the menus scrolls sideways, except inside the region of a wide table. Before, the table of new columns widened two of them, an unbroken SHA-256 two more, and the table of libraries the one of the licences.
- The template holds 205 more messages: the dialog's, the engines' refusals, notes and descriptions, what the tables are, and the register's texts for its new methods.
- What it does not do yet:
  - nothing is rounded on the way. A certificate that rounds differs in its last digits, by up to 0.001 % for a density to 0.01 kg/m³, and as much for a calorific value to 0.001 MJ/kg;
  - the gas to the engine room is read only as an energy, not as a volume or a mass, and the calorific value of the displaced gas is not read from a column;
  - a step takes all its rows as loaded or all as unloaded;
  - a volume is needed even where only the density is wanted;
  - the mass is that of the LNG alone. The mass transferred of ISO 6578 has the mass of the displaced gas taken off;
  - uncertainties are not calculated. The handbook gives 0.5 to 0.7 % for the energy, most of it from the volume and the density;
  - the volumes are used as stated: gauging, trim, list and tank tables come before this method.

**Rejected.**

- A density with a warning for LNG outside the limits. A value that is there gets used, and nothing says how wrong it is.
- Taking the displaced gas as methane unless told otherwise. The handbook reports that as common practice in Japan. On the handbook's own LNG, with 0.73 mol% of nitrogen, the gas in equilibrium gives 1,734 MMBtu more to pay for than methane does, 0.05 % of the cargo.
- An atmospheric pressure of 1,013.25 mbar where none is stated, or a fixed share, such as 0.3 % of the energy, for the displaced gas. Either is a guess that would look like a measurement.
- The enhanced method, which adds a term for the pressure and reaches to 135 K. It is for small ships with pressurised tanks, and it needs the pressure of the LNG. It can come as a choice of its own.
- Rounding each intermediate value as certificates do. How is for each contract to say. It can come as a setting once contracts are at hand to compare with.
- A limit on the deviation that marks a cargo as wrong. The new column sorts and filters by whatever limit the contract sets.
- Leaving the gas steps' totals as they were compared, so as to spare the recorded rounding. Of two analyses that add up to 101 % on paper, one would pass a tolerance of 1 mol% and the other not, by how doubles add up their shares.

### 3.44 Decision D-55 (R3): two parties' figures for each LNG cargo are compared value by value, and the difference of the energy is split by the volume, the density and the calorific value it comes from

**Context.** An LNG cargo is measured on the ship, and some terminals measure it again ashore, by a meter in the line or in their tanks. The two never agree exactly. The manual for custody transfer of the U.S. National Bureau of Standards (NBSIR 85-3028, 1985) works out one cargo both ways: 2,884.324 TJ on the ship and 2,887.4 TJ in the shore tanks. They are 0.11 % apart, less than the error it estimates for either. An analyst with two registers asks which cargoes are further apart than they may be, and why. The answer to the second question says whom to turn to: those who gauged the tanks, those who sampled the LNG, or those who deducted the gas that took its place.

The comparison of decision D-51 answers the first question. For the second it gives the percentage by which each value differs, and these leave open how much of the energy's difference each of them makes. A quick sum does not settle it either. Where the volume, the density and the calorific value all differ, what one of them makes of the energy depends on which of them is changed first.

Two energies can also be apart because they are taken at two reference temperatures of combustion. Methane burned at 15 °C gives 0.10 % more than at 25 °C (ISO 6976:2016, table 3), nearly as much as the two measurements of the manual's cargo differ by. No unit says which it is, and FR-CNV-03 has a calculation that mixes conventions raise an error.

**Decision.**

- **A comparison splits one value by the others it is the product of (protocol 0.53).** `CompareRequest.split` names one of the values compared and the two to four others that multiply to it. For each matched row the answer says what each factor makes of the difference and what lies beyond them. It says the same for all rows together and for each value of each key column, so with the ship as a key, for each ship. A row that lacks a factor on a side is counted, and not split. Totals are refused, because the sums of the volumes, the densities and the calorific values do not multiply to the sum of the energies.
- **A factor's part is its mean effect over every order.** The factors go from the right's values to the left's one after another, and each changes the product by something at its turn. Its part is the mean of that over every order in which they can go. Of two factors, the first one's part is (x₁ − y₁) × (x₂ + y₂) ÷ 2. The parts add up to the whole difference of the two products. It does not matter which factor is named first, and exchanging the sides changes only the signs. The formulas for two, three and four factors are published, with worked examples, in a manual of the U.S. Bureau of the Census (P. Das Gupta, *Standardization and Decomposition of Rates*, P23-186, 1993).
- **What the values have beyond their factors is a figure of its own.** It is the left's value less its product, less the same on the right. For an LNG cargo that is the displaced gas and the gas to the engine room, which the energy takes into account and the product does not. An energy that leaves them out, or that is in another unit than its column says, shows there and nowhere else.
- **Units decide what multiplies to what.** Each quantity has its powers of length, mass, time and standard volume (`src/model/products.ts`), and those of the factors have to add up to those of the value. So the split is not for LNG alone: it takes a day's gas by its rate and its hours, or an energy by its standard volume and its calorific value by volume. A value without a unit is refused, and so are values at two standard conditions (FR-CNV-03).
- **Two reference temperatures of combustion are refused (FR-CNV-03).** A calculated value is at the temperature of its gas or LNG step, also once it is converted or resampled. Any other is at the temperature that the conventions of its dataset state, a contract's before the project's. An energy or a calorific value whose two sides are known to be at different temperatures is not compared, and the message names both. Where one side or neither says it, the summary says so, and that 15 °C instead of 25 °C alone gives about 0.1 % more. It says nothing where no gas is compared, because an energy may be electricity.
- **The view proposes the four values of a cargo.** When both datasets have a volume, a density, a calorific value and an energy, Review › Compare… pairs them, whatever each side names them, and proposes to split the energy by the other three. The key is the cargo's number, and the next key it offers is the ship. The tolerances are left for the analyst to give (decision D-51). What is checked, such as the ship's figures, goes on the left, because the percentages are of the right's values.
- **The comparison stays while a slip is corrected.** The tab keeps its choices and its figures while another tab is in front. Once the project or the choices have changed, it says so and asks to compare again. Before, it lost both whenever another tab came to the front, so correcting a cell meant filling in the form again. Closing the tab drops them.
- **Register of calculation methods 2026.12.** It has 31 methods with 125 reference cases. The new method, *The difference of a product split by its factors*, has seven: the Census Bureau's three examples, the cargo of NBSIR 85-3028, and three worked out by hand. *Values compared within a tolerance* now says that two reference temperatures are refused, and why.
- **One answer in both engines.** Each order's product is added together with the reverse order's, so that exchanging the sides gives the same digits, and both engines work in the same order (`src/engine/compared-split.ts`, `compared-basis.ts`; `compared_split.rs`, `compared_basis.rs`). Their figures are equal to the last bit.

**Consequences.**

- The published examples come out as follows:
  - Of the 3.076 TJ between the two measurements of the cargo, the volume makes 3.070 TJ. The rest is what the printed figures round off, as both have one density and one calorific value.
  - The parts of the Census Bureau's example with two factors come out to the cent. Those with three and four come out within 0.001, because the manual takes each as the difference of two rounded rates.
- The tests' example is `csv_lng_shore_register.csv`: the cargoes of decision D-54 as the terminal has them, with names and units of its own. Within 0.2 % for the volume, 0.1 % for the density, 0.05 % for the calorific value and 0.2 % for the energy, 8 of 13 volumes, 12 of 14 densities, 14 of 15 calorific values and 9 of 15 energies agree. Twelve cargoes have all that a split needs, and it finds what the generator planted:
  - The energy of 26-015 is 70.8 % less than the terminal's, and 70.5 points of that lie beyond the factors. It was written in MWh, in a column of MMBtu.
  - Once that cell is corrected, the twelve energies together are 0.003 % less than the terminal's. That hides one ship. The energies of the *Tern*'s four cargoes are 0.25 % less, all of it by the volume, and by nearly the same share each time.
  - The energy of 26-003 is 0.75 % more, nearly all of it by the density, which was that of the LNG as it was loaded. That of 26-010 is 0.36 % more, and 0.37 points lie beyond the factors, as the displaced gas was left in.
  - The terminal measured 26-013 when it was 1.2 K warmer. The volume makes −0.37 % of its energy and the density +0.37 %, and the two energies agree.
- Each of these figures was worked out apart from the engines, in exact fractions from the two files alone, and the browser tests expect them in both editions.
- The parity suite compares the engines on cargoes in units of each side's own, with the sides exchanged, by position and against themselves; on 150 generated pairs of files, with two to four factors in units drawn at random; on energies and calorific values at the temperatures of steps and of contracts; and on 20 splits that are refused.
- A comparison of 100,000 cargoes with their four values takes about 0.9 s with the split and 0.6 s without it in the TypeScript engine, and 0.65 s and 0.55 s in the native one.
- The comparison's form fits a window 320 pixels wide. Since decision D-19 it had not: each side took at least 290 pixels, more than the view has in such a window, and no test looked. One does now, with the split's tables, in both themes.
- The template holds 50 more messages: the view's, the engines' refusals and summary lines, and the register's texts for its new method.
- What it does not do yet:
  - it does not say how far apart two figures may be. A tolerance worked out from the uncertainties of the two measurements can be typed in as a percentage;
  - it does not convert a value from one reference temperature to another, which takes the composition. Data › Gas properties… and Data › LNG energy… calculate it at either;
  - within what lies beyond the factors, it does not tell the displaced gas from the gas to the engine room;
  - a comparison is neither recorded nor exported (decision D-19);
  - keys match as they are written. A cargo numbered `26-001` on one side and `26/001` on the other is on one side only, and so is one whose ship is spelled in two ways when the ship is a key;
  - where the conventions of a dataset state a reference temperature, its energies count as a gas's. Electricity in two datasets at different temperatures is refused too;
  - an LNG metering expert has not reviewed the method, so it is not called validated.

**Rejected.**

- Changing the factors in one fixed order, such as the volume first. Another order gives other parts, and nothing says which is right.
- The effect of each factor alone, with a remainder for what they make together. The remainder belongs to no value, and nobody can look into it.
- Parts by logarithms, which are as even-handed. They need every value to be above zero, and a rate or a day's hours can be zero.
- A step that adds the parts to a dataset as columns. A comparison has two sides, and its figures belong to neither dataset.
- A menu entry of its own for ship against shore. It would do what Compare… does, under another name.
- Only a note where two reference temperatures are known to differ. The difference would be in every figure below it, and FR-CNV-03 asks for an error.

### 3.45 Decision D-56 (R3): the boil-off of LNG is worked out from one reading of the tanks to the next or over each passage, per day, as a share of what the contract names, and against what is guaranteed

**Context.** Heat leaks into the tanks of an LNG carrier, and some of the cargo boils off all the time: laden about 0.1 to 0.15 % of the tanks' capacity in a day, in ballast less. A time charter guarantees how much it may be, and the two parties settle what is above or below that. The figures are in the ship's noon reports, which say each day what is in the tanks. The sum looks simple, and what goes wrong with it does not show in its result:

- a ship's clocks are moved as it sails, so from one noon to the next there are 23 or 25 hours. Taken for 24, they make the boil-off per day about 4 % wrong;
- charters do not agree on what the rate is a share of. That of the *Golar Winter* (2007) takes the gross capacity of the tanks, however full they are, and ShellLNGTime 1 takes the cargo loaded;
- LNG that was pumped ashore between two reports has not boiled off, and a report that was sent twice states it twice;
- hours off hire do not count against the guarantee, and the LNG boils off in them all the same;
- a slip in one reading makes too much boil-off before one report and too little before the next, and the total does not show it.

The product specification asks R3 for boil-off tracking, as an independent check and with the sign-off of an LNG metering expert. That review has not taken place, so the new method is not called validated.

**Decision.**

- **A step that adds columns (protocol 0.54).** `boil_off` adds up to 13 columns. Since the reading before, or over a passage, they are the boil-off, the days, the boil-off per day, its rate, what was guaranteed and by how much the boil-off is above it. Since the first reading of a series they are the same, as totals and means. The last one says whether a reading is the last of its series, so a filter on it leaves one row for each voyage, with its totals. It is a working step, as gas properties are (decision D-53), so checks, later steps, filters, recipes, reports and exports see its columns.
- **Boil-off is what charters take it for.** It is what was in the tanks before, less what is in them after, plus what was put in and less what was taken out meanwhile. An empty cell of either is none. The rules for the guarantee are those of the *Golar Winter*'s time charter, which was read in full.
- **The rows are readings or passages.** A reading states what is in the tanks at a time. The rows with the same values in the series' columns, such as the voyage and the leg, follow one another by their times, in whatever order the file has them, and each is compared with the one before. A passage states both quantities in one row, with its start and its end or the time it took.
- **The time is the one that passed.** It is the time between the readings, or a column that states it, such as the hours since the last report. Times in UTC or with an offset are as far apart as they were. Where times name no zone, a day on which the clocks were moved counts as 24 hours, and dates count whole days; the preview says so. A stated time is compared with the time between the readings, and the preview names the row where the two are furthest apart. An hour apart, the ship's clocks were moved; a day apart, a report is missing.
- **What the rate is a share of is asked, never assumed.** It is an amount typed or in a column, such as the capacity of the tanks, or the first reading of each series. Without one there is no rate, and a guarantee as a share per day is refused. The form starts without a choice and says that one is missing.
- **The guarantee counts only the time that counts.** It is a share of that base or an amount per day, typed or in a column. Where a column states time that does not count, such as hours off hire, the excess over the whole passage is taken in proportion to the time on hire, as the charter has it (Schedule II, article 8). A passage of ten days that lost 2,500 m³, with 200 m³ a day guaranteed, is 500 m³ above. With two of its days off hire, it is 400 m³ above.
- **Nothing is filled in.** A row without a quantity is no reading, and the next one counts from the reading before it, so no boil-off is lost. Where another cell is empty or holds what cannot be, a passage ends before it starts, more time does not count than there was, or no time passed, the values that need it stay empty, and so do the later totals that do. The preview, the result and the log entry count the rows for each reason and describe the first. A step that would give no row all its values is refused, with the reason that most rows have.
- **What looks like a slip is said, not judged.** The preview counts the rows that hold more LNG than what was put in explains, and names the first of them, the one with the highest boil-off per day and the one with the largest excess. A boil-off below zero is given as it is.
- **Units (release 2026.4).** `registry-2026.4.json` has one unit more than release 2026.3, `%/d`, and `quantities-2026.3.json` one quantity more, the fraction per unit of time. A boil-off rate is neither a share nor an amount per day, so it has a unit of its own. Volumes give m³ and masses give t. A step that mixes the two is refused.
- **The form proposes the columns that the headers name.** For a noon report these are the LNG on board, the times in UTC before the ship's own, the LNG discharged, the hours off hire, the stated guarantee, and the columns that tell voyages apart. Fuels, water and the boil-off that the ship itself reports are not taken for the cargo. What the contract settles is left to choose.
- **Register of calculation methods 2026.13.** It has 32 methods with 133 reference cases. The new method, *Boil-off of LNG between two readings of its tanks*, has eight.
- **One answer in both engines.** Both take the rows in the same order and use only + − × ÷ (`src/steps/boil-off.ts`; `boil_off.rs`, `boil_off_step.rs`), so their figures are equal to the last bit.

**Consequences.**

- The published figures come out. A rate of 0.15 % on a tank of 10,000 m³ is 15 m³ a day, however full it is (CE Delft, *LNG boil-off gas at berth*, 2025). The rates of the *Golar Winter*, 0.15 % laden and 0.125 % in ballast of 138,249.5 m³, are 207.4 and 172.8 m³ a day. No source at hand prints the readings of a voyage with their result, so the other cases were worked out by hand from the charter's text.
- The tests' example is `csv_lng_noon_reports.csv`, the noon reports of a ship of 174,000 m³ over three passages. As sent, its tanks seem to gain 91,365 m³. The generator gave it five slips:
  - one volume is typed 168,969 for 168,699. The tanks seem to gain 100 m³ before that report, and the next one has the highest rate, 0.297 % per day;
  - a departure was sent twice, so the 96,240 m³ it discharged seem to come back on board, and no time passed before the second copy;
  - one volume is `n/a`, and the next reading has the boil-off of both days;
  - one report is missing. The one after it states 24 hours, and 49 have passed;
  - two reports are in the wrong order, which makes no difference.
- With the second copy left out and the volume put right, 4,875 m³ boiled off in 34.9 days, 189 m³ less than was guaranteed. Of these, 2,829 m³ are from the first laden passage and 667 m³ from the second. In ballast it is 1,379 m³, with 14 hours off hire.
- Each of these figures was worked out apart from the engines, in exact fractions from the file alone, and the browser tests expect them in both editions.
- The parity suite compares the engines on readings by volume and by mass, by every way to count the time; with edits, exclusions, later steps, checks, exports, recipes and each other's project files; on 150 generated logs; and on 182 steps that are refused.
- A year of noon reports from 55 ships, 20,075 rows, takes 0.1 s to preview with eight columns in the TypeScript engine and 0.05 s in the native one. Each window of the grid then takes 0.04 s and 0.02 s, because the readings of a series depend on one another and all are read again for every window. On 500,000 readings a window takes 1 s and 0.3 s, and applying the step 2.2 s and 0.9 s.
- The template holds 174 more messages: the dialog's, the engines' refusals, notes and descriptions, and the register's texts for its new method.
- Two slips were found on the way:
  - the native engine refused signed rule packs with a rule for one of the six quantities of unit release 2026.2 (decision D-53), such as a calorific value by mass. It had a list of quantities of its own. It now takes them from the table that both engines read, as the TypeScript engine does;
  - in a dataset without an identifier, the messages of the checks for repeated times, times out of order and gaps ended with a space and a full stop. They now end with "in the dataset".
- The 35 projects saved by the build before decision D-54 still open in both engines with every check passing. Only those messages read otherwise.
- What it does not do yet:
  - a volume is used as it is stated, at whatever temperature the LNG has. By the tables of decision D-54, LNG takes about 0.3 % more room for each degree that it warms, so a cargo that warms by one hides two or three days of its boil-off. Masses do not have this error;
  - the heat that warms the LNG, and so does not boil it off, is not taken into account;
  - LNG made from the vapour on board is back in the tanks at the next reading. The boil-off before that is found only where a column states what was put back, chosen as put in;
  - exceptions of a contract, such as bad weather or an order to vaporise more LNG, are not known. Their hours can be stated in the column of the time that does not count;
  - uncertainties are not calculated. A small error in either reading is a large one in their difference;
  - on 500,000 readings with this step, checks take 10 s in the native engine and 13 s in the TypeScript one, against 0.5 s and 8 s without it, and a native save takes 9 s instead of 1 s;
  - an LNG metering expert has not reviewed the method, so it is not called validated.

**Rejected.**

- Leaving it to calculated columns. A calculation reads one row, and the reading before is in another.
- Taking the capacity of the tanks as the base unless told otherwise. Where the contract means the cargo loaded, that guarantees 2 % too much for a ship filled to 98 %, and far more for a part cargo.
- Taking only the guarantee in proportion to the time on hire. The boil-off of the hours off hire would then count against the ship.
- Filling in a missing reading from its neighbours. It would give each day a boil-off that nobody measured. The next reading has that of both days together.
- Taking a boil-off below zero as none. It hides the slip and makes the total too high.
- A view of its own for voyages. A filter on the last readings gives one row for each, in the grid, in reports and in exports.
- Keeping the results of the step in memory between the windows of the grid. Logs of noon reports are small enough to be read again each time, and what is kept has to be dropped at every edit, exclusion and change of an earlier step.

### 3.46 Decision D-57 (R3): what each LNG cargo caused until it was delivered is added up by stage and by source, for each MMBtu delivered, and stated in a document of its own

**Context.** Buyers of LNG ask what was emitted for the cargo that they take. Two frameworks say what a statement of it holds: the SGE methodology, written by Chevron, QatarEnergy and Pavilion Energy (first edition, 2021), and that of the importers' group GIIGNL (2021). What the ship emits follows from the fuel that it burned, by the factors of Regulation (EU) 2015/757 or of the IMO's guidelines of 2024. The figures come from a register with a row for each cargo, and what goes wrong in it does not show in the result:

- a stage's figure is for each unit of energy that left that stage, and the stages after it use up a part of the gas. Added up as they stand, the figures come out too low. The methodology's own example comes to 8.71 kg for each MMBtu in this way, and to 10.02 when it is done right;
- a part of the LNG that a ship burns leaves its engines unburned, as methane. On the round trip that Balcombe and others measured (2022) it is about a third of the CO₂ equivalent. How much it is depends on the engine: 0.2 to 3.1 % of the LNG by the EU's table;
- one tonne of fuel has other totals by other tables. 1,000 t of LNG in medium-speed Otto engines is 3,561 t of CO₂ equivalent by the EU's shares and the IPCC's fifth report over 100 years. Over 20 years it is 5,297 t;
- the CO₂ equivalent that a plant states holds its methane already, and the methane stated beside it is easily added again;
- both frameworks count the voyage that the ship made empty to fetch the cargo. A register that has only the laden one does not say so.

The product specification asks R3 for an emissions statement for each cargo, and for the sign-off of an LNG metering expert. That review has not taken place, so the new method is not called validated.

**Decision.**

- **A step that adds columns (protocol 0.55).** `cargo_emissions` reads a table with a row for each cargo and adds up to 18 columns: the CO₂ equivalent of everything, of what came before the loading, of the ship, of each stage and of each voyage, with the first three also for each MMBtu delivered; the gases of the ship; the methane of everything by mass, for each MMBtu and as a share of the LNG delivered; and the share of the total that rests on secondary data. It is a working step, as gas properties are (decision D-53), so checks, later steps, filters, recipes, reports and exports see its columns.
- **Everything is a list of sources.** Each says where it was, what it was, how much, and where the figure comes from. Its data are primary, of the cargo's own chain, or secondary, of an industry, a region or a typical stage. The places are production, transmission and liquefaction, or everything before the loading in one figure; and the ballast voyage and the laden one, or both in one figure. A source is a fuel by its mass, or a gas or a CO₂ equivalent as its source states it, by mass or for each unit of energy. Its amount is in a column or typed for every cargo.
- **Fuels are counted by published factors.** `src/emissions/factors-2027.1.json` has eight of them: heavy and light fuel oil, gas oil, and LNG by what burns it. It has two tables, that of Regulation (EU) 2015/757 as amended in 2023 and that of IMO resolution MEPC.391(81). As both say, the factors count for the fuel that burned, and all that leaves unburned counts as methane. A share or a CO₂ factor that the ship measured takes the place of the table's. The register cites its sources, and `listEmissionFactors` serves it. A released one is never edited.
- **The warming potentials are chosen, never assumed.** They are the IPCC's over 100 years of its fifth, sixth or fourth report, or over 20 years of its fifth, or they are typed. The EU, the IMO and the SGE methodology take the first. The form starts without a choice and says that one is missing.
- **A figure for the energy that left a stage is carried to the cargo.** It counts for the energy loaded, times the shrinkage factor of each stage after it: the energy that goes into that stage for each unit that leaves it. All figures for each MMBtu are then for the energy delivered, by gross calorific value, so those of the stages add up to the total.
- **Nothing counts twice.** Methane that a stated CO₂ equivalent holds can be given as such. It counts as methane and adds nothing to the total. One figure for everything before the loading is refused beside one for a stage of it. Where a CO₂ equivalent leaves open how much of it is methane, no total of the methane is given.
- **Nothing is filled in.** An empty cell means none only where the source says so, as for a mast that vented nothing. Otherwise the cargo gets no value that needs the cell, and so no total. The preview, the result and the log entry count these rows for each reason and describe the first. A step that would give no cargo all its values is refused, with the reason that most rows have.
- **What looks like a slip is said, not judged.** The preview counts the cargoes that delivered more energy than was loaded and names the first, and it names those with the least and the most for each MMBtu.
- **A document for each cargo.** The job `emissionStatements` works out the statements of up to 500 cargoes, and the export profile `emissions-statement` writes each as a PDF. A document holds nothing of the other cargoes, so it can go to the buyer as it is. It says what was emitted in all, by stage, by source and for each MMBtu, the methane in it and the share on secondary data; where each figure was read and its source; the factors and warming potentials with their sources; what is not included; and every value behind it that was changed by hand, with the reason. It also says that no independent party has verified it. A cargo that lacks a value has no document.
- **The figures are those of the step.** A statement reads the cells as the step does, whatever later steps make of its columns. The rows that are left in the output are the cargoes. Nothing is recorded, so every role may look at the statements, and an Analyst exports them.
- **Each document is checked twice.** The export opens it again and compares its lines, fonts, title and checksums with what was written. `tests/oracle/check_statement.py` works every figure out again from the register's own file, in exact fractions and with factors of its own, and finds them in the documents with two other PDF readers.
- **Units (release 2027.1).** `registry-2027.1.json` has 20 units more than release 2026.4, and `quantities-2027.1.json` three quantities more: a mass of CO₂ equivalent, that for each unit of energy, and a mass for each unit of energy. What a CO₂ equivalent weighs depends on the warming potentials behind it. So it is a quantity of its own, which is neither converted into a mass nor added to one.
- **IMO numbers are identifiers.** A column whose name says IMO and whose values all have seven digits is an identifier, although a ship's number comes again with each of its voyages. It was taken for a measure.
- **Register of calculation methods 2027.1.** It has 33 methods with 141 reference cases. The new method, *Greenhouse gas emissions of an LNG cargo until its delivery*, has eight.
- **One answer in both engines.** Both add up the sources in the order of the step and use only + − × ÷ (`src/steps/emissions.ts`, `src/engine/statement.ts`, `src/export/statement.ts`; `emissions.rs`, `emissions_step.rs`, `statement.rs`, `statement_export.rs`), so their figures are equal to the last bit and their documents to the last byte.

**Consequences.**

- The published figures come out:
  - the methodology's chain, 10.02 kg for each MMBtu;
  - seven of the fuels that the EU's expert group worked out for FuelEU (working draft of May 2025), from 57.58074 g of CO₂ equivalent for each MJ for LNG in slow-speed Diesel engines to 78.24420 for heavy fuel oil, and its ship that burns three of them, 66.19533;
  - the round trip of Balcombe and others, 4,600 t of CO₂ and 68.1 t of methane: 7,050 and 10,500 t of CO₂ equivalent with the two warming potentials that the authors take.
- The tests' example is `csv_lng_emissions_register.csv`, the 14 cargoes that a plant loaded in half a year. Its generator gave it six slips:
  - a cell is empty: the gas that the main engines of one ship burned, 738 t;
  - one shrinkage factor is written the wrong way round, 0.9164 for 1.0912;
  - the energies loaded and delivered of one cargo are exchanged;
  - one cargo was sent twice;
  - the generators of one ship burned -91 t;
  - one cargo states the sum of its stages' figures as they stand, 9.80 kg for each MMBtu, where 10.37 is right.
- As sent, 12 of its 15 rows have a total. The preview says why the other three have none, and names the cargo whose energies are exchanged. The view of the statements has the way to the cell of each, and says that a cargo is named by two rows. Put right, the 14 cargoes come to 533,362.2 t of CO₂ equivalent for 51,498,595 MMBtu, from 9.886 to 10.978 kg for each. All of them but the one with the added-up figures then agree with what the plant states, to its last digit.
- The check from outside agrees with all 1,526 figures of those statements and finds them in the 42 pages of the documents. Given one wrong correction it reports 19 differences, and 61 where a document is another cargo's.
- The parity suite compares the engines on cargoes by stage and by voyage; with edits, exclusions, later steps, checks, exports, recipes and each other's project files; on 150 generated registers, with the documents of every tenth; and on 294 steps and 33 requests for statements that are refused.
- A register of 20,004 cargoes with 11 sources takes 0.1 s to preview with all 18 columns in the TypeScript engine and 0.07 s in the native one, and 3.8 s and 1.9 s to apply. The TypeScript engine works out the statements of 500 cargoes in 0.04 s, and writes and reads back their documents in 5.2 s.
- The template holds 394 more messages: the dialog's and the view's, the engines' refusals, notes and descriptions, the names of the fuels, tables and warming potentials, and the register's texts for its new method.
- Two things changed on the way for every document and view:
  - the subscript digits of a formula, as in CO₂, are written as plain digits in a PDF. Its standard fonts have none, and a question mark stood there;
  - a package's file name breaks where a view is narrower than it. It ran out of the side.
- What it does not do yet:
  - a column of fuel stands for one kind of engine. A register of ships with different engines needs a column for each, or a filter and a step for each kind of ship;
  - what a ship burned on a voyage with several parcels has to be divided among them first, and a figure for each tonne of LNG has to be made an amount with a calculated column;
  - it ends at the delivery. Regasification and the use of the gas are not counted, nor is what it took to make the ship's fuel. Each document says so;
  - offsets and credits are not counted;
  - uncertainties are not calculated;
  - the values of the sixth report over 20 years are not offered, because they could not be confirmed at their source. They can be typed;
  - a statement says what the figures given to it come to. It is not a verification, which both frameworks ask for, and nobody from the LNG trade has reviewed the method, so it is not called validated.

**Rejected.**

- Adding up the intensities of the stages. It is the simplest way, and too low wherever a later stage uses gas.
- Warming potentials of the fifth report unless told otherwise. FuelEU takes those of the fourth, and GIIGNL's framework those of the latest. For LNG in medium-speed Otto engines the two are 4 % apart, and a statement that does not name them leaves its reader to guess.
- Taking the kind of engine from the ship's name. A list of ships is out of date the day it is made, and one ship has several kinds of engine.
- A document with a gap where a figure is missing. Its total would be too low, and the gap is easily overlooked.
- One document for all cargoes, or a workbook. Each buyer would see what the others bought.
- A statement without a step, straight from a form. The figures would be in no column, so no check, chart or comparison would see them, and the log would not say how they were made.
- Turning a stated CO₂ equivalent over to other warming potentials. Nobody can tell how much of it is methane unless its source says so.

## 4. Long-term architecture

### 4.1 Editions and runtimes

```text
                 ┌──────────────────────────── same UI build (React, TypeScript) ───────────────────────────┐
                 │ menu bar · process toolbar · project tree · centre tabs · properties · issues/log/jobs   │
                 └───────────────┬───────────────────────────────────────────────┬──────────────────────────┘
                                 │ EngineClient (protocol 0.x)                   │
          ┌──────────────────────┴─────────────┐                 ┌───────────────┴────────────────────────┐
          │ Browser Lite edition               │                 │ Desktop edition (Tauri 2)              │
          │ workerTransport (postMessage)      │                 │ tauriTransport (invoke + events)       │
          │   └─ Web Worker: LocalEngine (TS)  │                 │   └─ native engine (Rust):             │
          │      in-memory column store        │                 │      DuckDB (out-of-core SQL, spill)   │
          │      memory budget, partial import │                 │      Parquet working files             │
          └────────────────────────────────────┘                 │      GDAL/PROJ (spatial, CRS)          │
                                                                 └────────────────────────────────────────┘
   Node (tests, benchmarks):  inProcessTransport(LocalEngine)    |    stdioTransport(native engine, headless)
```

- **UI.** Depends only on `model` (shared types) and `engine-api` (protocol and client). It never imports engine internals. A unit test enforces this boundary.
- **Engine protocol.** JSON-serialisable method calls plus an event stream. Long operations are jobs with progress and cancel. Data is read in row windows of up to 1,000 rows. Files are passed **by reference** (`{kind:'blob'}` in the browser, `{kind:'path'}` for native), so file bytes never cross the UI boundary on desktop.
- **Engines.**
  - `LocalEngine` (TypeScript): Lite edition, and reference implementation.
  - `tracewell-engine` (Rust, from slice 2): desktop edition and big data.
  - Both pass `tests/conformance`.

### 4.2 Engine abstraction rules

1. Steps (unit conversion, coordinate transformation, filter, column selection) and rules (check primitives) are **declarative JSON**, so each engine translates them natively (TypeScript functions or SQL).
2. Every engine maintains the same **audit log format**, the same **canonical value encoding** and the same **digests** (§9.4), so outputs can be compared bit for bit.
3. Engines report `capabilities` (formats, memory budget, spill, CRS transform). The UI adapts to them rather than assuming.
4. Protocol versions follow semantic versioning. A major mismatch is refused with a clear message.
5. Every engine gives the **members of an answer in the same order**. The order shows wherever an answer is written out as JSON text (a geometry in the grid, an old or new value in the log, the Log sheet of an export) or listed member by member (how a file is read), so it is part of the contract, and the parity suite compares it for every kind of answer.

### 4.3 Path to 10 GB+ (G4, NFR-03, NFR-04)

| Phase                                  | Where                                                           | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A: contract hardening (slice 2)        | this container                                                  | Freeze protocol 0.x. Add `stdioTransport` (JSON lines plus binary frames). Grow `tests/conformance` so every scenario is fixture → expected issues and digests.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| B: headless native engine (slices 2–3) | this container (Rust 1.97 works; only the GUI shell is missing) | Crate `crates/tracewell-engine` on `duckdb` (bundled DuckDB 1.5) with its Arrow appender. Import (decision D-12) runs three stages at once: a reader thread hashes, decodes and tokenizes the file exactly as the TypeScript reader does; worker threads parse row slices into typed Arrow batches; an appender writes them to a staging database. Typed values go to the rows table, and the source text of every failed parse or matched null marker to a side table of exceptions, so no raw value is lost and the rows table stays narrow. Both become Parquet working files (FR-IMP-09). DuckDB `memory_limit` and `temp_directory` give spill-to-disk (NFR-04). Each check primitive has one SQL template (§8.3). Projects are saved and opened natively in the same `.twp` container, with the working Parquet files as caches (decision D-13). The overlay is a table of edits per edited column, joined into the dataset's views, and steps are SQL views: conversions as computed columns, filters as one `WHERE` (section 8.1). Workbooks are read by a port of the TypeScript reader rather than `calamine`, so layout detection and every cell conversion match it (decision D-12). Excel exports are written by a port of the TypeScript writer that streams the Data sheet's rows to disk. The conformance suite runs against it over stdio, and the Playwright suite through the host bridge (decision D-14). |
| C: 10 GB benchmark (slice 2)           | this container, then the reference laptop                       | `fixtures/generators/gen-large-csv.mjs` writes a seeded 10 GB CSV (124 million rows). Import → check → export is measured under `memory_limit` = 50% of RAM, and results are published in `docs/benchmarks.md` (14 minutes on 4 cores, peak 7.19 GiB against a 7.86 GiB budget). The budget covers the whole engine process: DuckDB gets it less a reserve (a quarter, at least 512 MiB) for memory DuckDB does not count, the C allocator is limited to two arenas, and each finished job returns freed memory to the system. Large projects need a decision record on `.twp` layout (stored ZIP64 versus a project folder exported to `.twp`), because NFR-11 budgets disk at 3× the data size.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| D: desktop shell (later)               | a Windows build runner with WebView2                            | Tauri 2 loads the same UI build. `tauriTransport` uses commands and events. Native file dialogs pass paths. GDAL and PROJ are linked natively. A crash-recovery journal is kept on disk (FR-PRJ-03 becomes "replay the journal").                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

The Lite edition keeps `LocalEngine`. Above its memory budget it imports a partial preview, raises `TW-IMP-006` and tells the user the desktop edition handles the file.

---

## 5. Slice 1 architecture

### 5.1 Runtime topology

```text
Browser tab (production build served from 127.0.0.1 in tests)
 ├─ Main thread: React UI (ui-shell + ui-views), zustand store, EngineClient
 │      │ postMessage RPC (structured clone; Uint8Array transferred)
 └─ Module Web Worker: LocalEngine
        ├─ ingest  (csv | xlsx | geojson readers → detect → table)
        ├─ rules   (check primitives over the working view)
        ├─ steps   (convert_unit, transform_crs, filter, select_columns → View)
        ├─ audit   (hash-chained append-only log; the single source of truth)
        ├─ export  (writers → read-back → package → re-open package → verify)
        └─ project (.twp write/read; integrity checks)

Node (Vitest): the same LocalEngine via inProcessTransport; fixtures read from disk.
```

There is no SharedArrayBuffer and no cross-origin isolation, so plain static hosting works and the future Tauri custom protocol needs nothing special.

### 5.2 Repository layout (single npm package)

```text
tracewell/
├── package.json            # private, "type": "module", exact pins, engines.node ">=22.12"
├── package-lock.json       # committed; installs with `npm ci`
├── tsconfig.json           # strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes,
│                           # moduleResolution "bundler", paths "@tw/<module>" -> src/<module>/index.ts
├── vite.config.ts          # React plugin, @tw/* aliases, CSP meta injected at build only, worker format "es"
├── vitest.config.ts        # environment node; include src/**/*.test.ts, tests/conformance, tests/architecture
├── playwright.config.ts    # chromium with the Lite engine and with the native one (D-14), browsers from /opt/pw-browsers, webServer = build + preview on 127.0.0.1:4173
├── eslint.config.js        # @eslint/js + typescript-eslint + react-hooks
├── .prettierrc.json  .gitattributes (fixtures/** binary)  .npmrc (save-exact=true, engine-strict=true)
├── index.html
├── LICENSE  NOTICE  README.md
├── docs/                   # this document, twp-format.md, rule-catalogue.md, units-sources.md, benchmarks.md
├── src/
│   ├── model/              # shared types, canonical encoding, zod schemas, errors (everyone depends on it)
│   ├── io/                 # ByteSource/ByteSink, SHA-256, text encodings, deterministic ZIP
│   ├── units/              # cited unit registry (JSON), header-unit parser, conversions, physical bounds, source qualities
│   ├── geo/                # geometry validation, bbox, lat/lon heuristics
│   ├── gas/                # cited gas component data of ISO 6976 and LNG density data of ISO 6578 (JSON), a gas's properties from its composition (D-53), an LNG's density and a cargo's energy (D-54)
│   ├── methane/            # cited technology library (JSON), site hierarchy, reconciliation and attribution
│   ├── engine-api/         # protocol, EngineClient, transports, serve(), stub engine
│   ├── formats/csv/        # CSV/TSV sniff, streaming tokenizer, reader, writer
│   ├── formats/xlsx/       # XLSX reader (ZIP + SAX), legacy .xls reader (OLE + BIFF8), layout detection, sheets read as one, writer
│   ├── formats/geojson/    # streaming GeoJSON reader, writer
│   ├── formats/kml/        # KML 2.2 writer, reader and KML/KMZ importer (Google Earth)
│   ├── formats/flatgeobuf/ # FlatGeobuf writer, reader and importer on a FlatBuffers builder and reader of its own
│   ├── formats/geopackage/ # GeoPackage writer and reader on an SQLite file format writer and reader of its own (D-16)
│   ├── formats/shapefile/  # importer of a zipped Shapefile (.shp, .dbf, .prj, .cpg)
│   ├── formats/json/       # streaming JSON records reader (array, JSON Lines, wrapped API response)
│   ├── formats/parquet/    # Parquet writer, read-back reader, row-group importer
│   ├── formats/pdf/        # PDF report layout and writer in the standard fonts, and its read-back reader (D-25)
│   ├── detect/             # type/unit/role/null-marker/date-format/timezone detection; value parsers
│   ├── table/              # column store, TableBuilder, RowSet, Overlay, View, digests
│   ├── audit/              # hash-chained append-only log
│   ├── ingest/             # preview and import pipeline (formats → detect → table), source hashing
│   ├── rules/              # rule-pack loader, check primitives, runner, built-in packs (JSON), signed packs (D-17)
│   ├── steps/              # step validation, conversion and filter compilation, view building
│   ├── export/             # profiles, package builder, read-back validators
│   ├── project/            # .twp writer/reader and structural integrity checks
│   ├── engine/             # LocalEngine: reducer, jobs, decisions, issues state, lineage, replay, worker entry
│   ├── ui-shell/           # layout, menus, toolbar, tree, status bar, bottom panel, commands, tokens, store
│   ├── ui-views/           # data grid, import preview, issues register, dialogs, export centre, properties, log
│   └── app/                # entry point, worker bootstrap, wiring
├── fixtures/
│   ├── messy/              # committed messy files + <name>.expected.json; SHA256SUMS
│   ├── generators/         # make_xlsx_fixtures.py (openpyxl, then LibreOffice re-save), make_gpkg_fixtures.py (SQLite), gen-text-fixtures.mjs, gen-large-csv.mjs
│   └── index.ts            # fixtureBytes(), fixtureSource(), fixtureExpectation()
├── tests/
│   ├── architecture/       # boundaries.test.ts (import allow-list)
│   ├── conformance/        # engine-agnostic workflow scenarios over EngineApi
│   ├── e2e/                # Playwright specs and shared offline-guard fixture
│   └── oracle/             # canonical.py, check_csv.py, check_bi.py, check_xlsx.py, check_geojson.py, check_geopackage.py, check_pdf.py, check_package.py, check_methane.py, check_report.py, check_statement.py, lo_roundtrip.sh
└── scripts/
    ├── test-all.mjs        # the single command
    ├── check-hygiene.mjs   # forbidden-name scan (patterns stored as SHA-256 token hashes)
    └── check-licences.mjs  # production dependency licence allow-list (reads `npm ls --omit=dev --all --json`)
```

**Why a single package and not npm workspaces.** One `package.json`, one lockfile, one `tsconfig.json`, one Vitest and one Vite config: there are no per-package build steps, version bumps or project-reference ordering to maintain. Module boundaries are still explicit and enforced:

- each module exports only through `src/<module>/index.ts`;
- other modules import it as `@tw/<module>`;
- `tests/architecture/boundaries.test.ts` fails the build on any import outside the allow-list in §6.2, and on any deep import (`@tw/x/...`).

Engineers can work in parallel, one folder each. If the CLI or the engine ever needs publishing, a folder can be promoted to a workspace without changing import names.

---

## 6. Module map

### 6.1 Modules and build order

Modules with the same build order can be built in parallel. Lower numbers come first.

| Order | Module          | Path                                                  | Depends on                                                                                |
| ----- | --------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 0     | tooling         | `tracewell/` (configs, scripts, `tests/architecture`) | none                                                                                      |
| 0     | model           | `src/model`                                           | zod                                                                                       |
| 1     | io              | `src/io`                                              | model, fflate, @noble/hashes                                                              |
| 1     | units           | `src/units`                                           | model                                                                                     |
| 1     | geo             | `src/geo`                                             | model                                                                                     |
| 1     | engine-api      | `src/engine-api`                                      | model                                                                                     |
| 1     | fixtures        | `fixtures/`                                           | model, io                                                                                 |
| 2     | formats-csv     | `src/formats/csv`                                     | model, io                                                                                 |
| 2     | formats-xlsx    | `src/formats/xlsx`                                    | model, io, saxes                                                                          |
| 2     | formats-geojson | `src/formats/geojson`                                 | model, io, @streamparser/json                                                             |
| 2     | formats-kml     | `src/formats/kml`                                     | model, io, saxes                                                                          |
| 2     | formats-flatgeobuf | `src/formats/flatgeobuf`                           | model                                                                                     |
| 2     | formats-geopackage | `src/formats/geopackage`                           | model                                                                                     |
| 2     | formats-shapefile  | `src/formats/shapefile`                            | model, io, geo                                                                            |
| 2     | formats-geotiff | `src/formats/geotiff`                                 | model, io                                                                                 |
| 2     | formats-json    | `src/formats/json`                                    | model, io, @streamparser/json                                                             |
| 2     | formats-parquet | `src/formats/parquet`                                 | model, hyparquet, hyparquet-writer                                                        |
| 2     | formats-pdf     | `src/formats/pdf`                                     | io                                                                                        |
| 2     | detect          | `src/detect`                                          | model, units                                                                              |
| 2     | table           | `src/table`                                           | model, io                                                                                 |
| 2     | audit           | `src/audit`                                           | model, io                                                                                 |
| 2     | gas             | `src/gas`                                             | model, io                                                                                 |
| 2     | emissions       | `src/emissions`                                       | model, io                                                                                 |
| 2     | ui-shell        | `src/ui-shell`                                        | model, engine-api, react, zustand, react-resizable-panels, lucide-react                   |
| 3     | ingest          | `src/ingest`                                          | model, io, detect, table, formats-csv, formats-xlsx, formats-geojson, formats-json, formats-parquet, formats-flatgeobuf, formats-geopackage, formats-kml, formats-shapefile, formats-geotiff |
| 3     | rules           | `src/rules`                                           | model, io, table, units, geo                                                              |
| 3     | steps           | `src/steps`                                           | model, table, units, geo, gas, emissions                                                  |
| 3     | export          | `src/export`                                          | model, io, table, units, geo, formats-csv, formats-xlsx, formats-geojson, formats-kml, formats-flatgeobuf, formats-geopackage, formats-parquet, formats-pdf |
| 3     | project         | `src/project`                                         | model, io                                                                                 |
| 3     | methane         | `src/methane`                                         | model, io, units, geo                                                                     |
| 3     | ui-views        | `src/ui-views`                                        | model, engine-api, ui-shell, @tanstack/react-virtual, maplibre-gl, pmtiles                |
| 4     | engine          | `src/engine`                                          | model, io, units, geo, engine-api, table, audit, ingest, rules, steps, export, project, methane, gas, emissions |
| 5     | app             | `src/app`, `index.html`                               | model, engine-api, ui-shell, ui-views, engine                                             |
| 5     | conformance     | `tests/conformance`                                   | model, io, engine-api, engine, export, fixtures                                           |
| 6     | e2e             | `tests/e2e`, `tests/oracle`, `playwright.config.ts`   | app (built), fixtures                                                                     |

### 6.2 Dependency diagram

```text
                                    ┌──────────┐
                                    │  model   │  (types, canonical encoding, schemas, errors)
                                    └────┬─────┘
          ┌───────────────┬──────────────┼─────────────┬───────────────┬──────────────┐
       ┌──┴──┐        ┌───┴───┐      ┌───┴──┐     ┌────┴─────┐     ┌───┴────┐         │
       │ io  │        │ units │      │ geo  │     │engine-api│     │fixtures│         │
       └──┬──┘        └───┬───┘      └───┬──┘     └────┬─────┘     └────────┘         │
  ┌───────┼────────┬──────┼───────┐     │        ┌─────┴─────┐                        │
┌─┴──────┐│┌───────┴┐ ┌───┴──┐ ┌──┴───┐ │        │ ui-shell  │                        │
│formats ││ │ table  │ │detect│ │audit │ │        └─────┬─────┘                        │
│csv/xlsx││ └───┬────┘ └──┬───┘ └──┬───┘ │        ┌─────┴─────┐                        │
│/geojson││     │         │        │     │        │ ui-views  │                        │
└───┬────┘│     │         │        │     │        └─────┬─────┘                        │
    │  ┌──┴─────┴─────────┴──┐  ┌──┴─────┴──┐ ┌──────┐  │                              │
    ├──┤ ingest │ export     │  │ rules     │ │steps │  │      ┌─────────┐             │
    │  └────────┴────────────┘  └───────────┘ └──────┘  │      │ project │─────────────┘
    │            └───────────────┬───────────────┘      │      └────┬────┘
    │                       ┌────┴─────┐                │           │
    └──────────────────────►│  engine  │◄───────────────┼───────────┘
                            └────┬─────┘                │
                            ┌────┴─────┐                │
                            │   app    │◄───────────────┘
                            └────┬─────┘
                  ┌──────────────┴───────────────┐
             ┌────┴──────┐                  ┌────┴────┐
             │conformance│                  │   e2e   │
             └───────────┘                  └─────────┘
```

Three modules are not drawn: `methane`, which `engine` uses, and `gas` and `emissions`, which `steps` and `engine` use.

The UI modules (`ui-shell`, `ui-views`) never import `engine`, `table`, `rules`, `formats`, `ingest`, `steps`, `export`, `project`, `methane`, `gas`, `emissions` or `audit`. Only `app` joins the UI to the engine, through `engine-api`.

### 6.3 Module responsibilities (summary)

| Module      | Responsibility                                                                                                                                                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| model       | The shared vocabulary: IDs, values, detections, schemas, issues, rules, audit entries, decisions, steps, export and project manifests, DTOs, error codes. Canonical JSON, number and cell encodings. Zod schemas for every persisted document.                           |
| io          | Byte sources and sinks over Blob/Uint8Array (and Node files in tests), incremental SHA-256, encoding sniff and decode, deterministic ZIP write and guarded ZIP read.                                                                                                     |
| units       | The single units library (FR-PRC-01): 136 cited units (release 2027.1, decision D-57), header-unit parsing, convertibility guards (dimension, convention, gauge/absolute), conversion methods, physical bounds.                                                          |
| geo         | Geometry structure validation, bounding boxes, lat/lon range and swap heuristics, point construction.                                                                                                                                                                    |
| engine-api  | The protocol (`EngineApi`, `EngineEvent`), RPC messages, `EngineClient`, worker, in-process and port transports, `serve()`, and a stub engine for UI development.                                                                                                        |
| formats-*   | One adapter per format: sniff (≤ 1 MiB), read as batches of raw rows with exact source locators, write. CSV, GeoJSON and JSON stream; Parquet reads one row group at a time through ranged reads; XLSX reads a ZIP in memory under a size guard, and a legacy .xls its OLE compound file. KML (slice 3) writes and reads KML 2.2 for the Google Earth profile and imports KML and KMZ. FlatGeobuf (slice 3) writes FlatGeobuf 3 for its profile and reads it for read-back and as an import format, on a FlatBuffers builder and reader of its own: the import streams the features (the spatial index is skipped), the sniff reads the header and the features of the MiB after the index, and the CRS is the EPSG code the header records. |
| detect      | Turns header text and sample rows into column plans: type, unit, role, null markers, date format, timezone, decimal separator, each a `Detection`. Builds per-column value parsers.                                                                                      |
| table       | Column store, streaming `TableBuilder` that keeps raw text for values that fail to parse, `RowSet` bitmap, `Overlay` of edits, `View` (overlay → derived columns → exclusions → filters → selection), digests.                                                           |
| audit       | Append-only, SHA-256 hash-chained log with no update or delete API (FR-AUD-02); verification; JSON Lines import and export.                                                                                                                                              |
| ingest      | Preview (detections + parsed sample) and full import: streams the source, hashes it in the same pass, enforces the memory budget, returns the dataset, import spec and notes.                                                                                            |
| rules       | Loads declarative rule-packs; runs check primitives over a view; produces issue drafts with stable IDs. Ships `tracewell.generic-dq` 0.1.0, 0.2.0 and 0.3.0 side by side (decisions D-47 and D-49) and `tracewell.system` 0.1.0 and 0.2.0 (decision D-48). Verifies signed `.twrules` files against the administrator's policy (decision D-17). |
| steps       | Validates steps; builds conversion methods; compiles filter predicates; plans gas properties, LNG energies, boil-off and the emissions of LNG cargoes and says what they make of the rows (decisions D-53, D-54, D-56 and D-57); builds the working and output views from a dataset, overlay, exclusions and steps.                                     |
| export      | Destination profiles, export planning (format-limit substitutions), writers, read-back validation, package assembly, package re-verification; the methane reconciliation's outputs (decision D-40); the emissions statements of LNG cargoes (decision D-57). |
| project     | `.twp` writer and reader, manifest validation, entry and original checksum checks. Audit-chain and replay checks are done by `engine`.                                                                                                                                   |
| methane     | The built-in methane technology library (FR-MET-01, decision D-34): reads and checks the versioned file of cited values, states its version and SHA-256, and gives a new project its technologies. Works out the hierarchy of sites, assets and sources, and its conflicts, from the names the datasets with a methane role give (FR-MET-02, decision D-35). Makes the reconciliation's Monte Carlo draws and works out its sites and totals from the rows the engine reads, the same bits as the native engine's (FR-MET-04 to FR-MET-07, decision D-36), and the sites and totals after the investigations' adjustments (FR-MET-09, decision D-37). Works out how long each site ran from the readings of its run signals (FR-MET-05, decision D-50). |
| gas         | The component data of ISO 6976:2016 (decision D-53): reads and checks the versioned file of cited values and states its version and SHA-256. Calculates a gas's calorific values, densities, Wobbe index, molar mass and compression factor from its composition, the same bits as the native engine's. The density data of ISO 6578 (decision D-54), in a versioned file of their own: the density of LNG from its composition and temperature, the limits it is good for, and the energy of a cargo. |
| emissions   | The factors of marine fuels and the global warming potentials (decision D-57): reads and checks the versioned file of cited values and states its version and SHA-256. Works out the gases of a fuel from what was burned, by a table or by what a ship measured, the same bits as the native engine's. |
| engine      | `LocalEngine`: project state, a single reducer applied to audit entries (live and replay), jobs with progress and cancel, decisions, issue states, lineage, save and open with replay verification, worker entry.                                                        |
| ui-shell    | Window layout, menu bar, process toolbar, project tree, centre tab host, properties host, Issues/Log/Jobs panel, status bar, command registry and shortcuts, design tokens and themes, UI store.                                                                         |
| ui-views    | Data grid with editing and reason flow, import preview with detections and overrides, issues register with drill-down, Convert, Transform, Filter and Columns dialogs, map view, export centre, properties content (column metadata, cell lineage), log view, jobs view, project open report. |
| app         | Bootstraps the worker engine, profile setup on first start, mounts the shell with views.                                                                                                                                                                                 |
| conformance | Engine-agnostic workflow scenarios that every engine must pass.                                                                                                                                                                                                          |
| e2e         | Playwright specs, the offline guard, independent oracle readers in Python and LibreOffice.                                                                                                                                                                               |

The exact exported signatures are listed in the implementation plan that accompanies this document. The type definitions in `src/model` are normative.

**Legacy Excel import (slice 2, FR-IMP-01).** An Excel 97-2003 workbook (.xls) is an OLE compound file (MS-CFB) whose `Workbook` stream holds BIFF8 records. The reader turns it into the same workbook model as XLSX (sheets with their visibility, the 1904 date system, cells with their number formats and dates, merged ranges, frozen panes, cached formula results), so layout detection, the importer and every check treat both alike, and the original is kept byte for byte with the media type `application/vnd.ms-excel`. Every sector number is checked, every chain is bounded by the size of the file, and a string cut off by the end of its record is refused, so a damaged or hostile file ends in an error, never in a loop. Excel 5.0/95 workbooks, encrypted workbooks and other Office documents are refused with what they are and how to save them as .xlsx. The test files are XLSX fixtures saved by LibreOffice as .xls, and both readers must give the same sheets, values and merged ranges.

**JSON and Parquet import (slice 2, FR-IMP-01).** Format detection reads content first: the `PAR1` marker is Parquet; JSON whose top-level object has a GeoJSON `type` (or a `.geojson` file) is GeoJSON; other JSON is tabular. The JSON reader decides the layout from the head of the file: an array of objects, one object per line (JSON Lines, NDJSON), or an object whose first member holding an array of objects has the rows (a saved API response; its other members are not imported, which the layout detection says). Keys become columns in first-seen order, nested objects and arrays are kept as JSON text, a missing key is a null, and numbers beyond the double range stay visible as text. Records stream one at a time, so memory is bounded by the largest record; a record that is not an object, or a JSON Lines line that is not JSON, stops the import with its record or line number. The Parquet reader takes the columns and the exact row count from the footer and reads one row group at a time through ranged reads, so the browser edition never holds more than one row group. Stored types are kept (dates, UTC timestamps, integers, booleans); what no cell value holds exactly (an integer beyond 2^53, a timestamp finer than a millisecond) is kept as text rather than rounded, nested columns become JSON text, and binary values hexadecimal text. GeoParquet geometry columns are read as binary for now. The native engine reads both formats with the same rules (decision D-12): Parquet through DuckDB, JSON with its own streaming reader.

**KML and KMZ import (slice 3, FR-IMP-02).** XML whose root element is `kml` is KML, and so is a ZIP archive whose first entry is a `.kml` document, or a `.kmz` that holds no workbook (KMZ); the KMZ's document is its first `.kml` entry at the root, conventionally `doc.kml`, else its first `.kml` anywhere. The document is decoded as its byte-order mark or XML declaration says: UTF-8 by default, UTF-16, and ISO-8859-1 or windows-1252 (read as windows-1252); another declared encoding is refused with the fix to save it as UTF-8, and so is a document type, as XML parsing never expands one. Each Placemark, at any depth, is a row located as `placemark <n>` (0-based). Its fields are keys in first-seen order over the file, as for GeoJSON: `folder` (the names of the Folders around it, outermost first, joined by ` / `), `name`, `description`, `timestamp` (TimeStamp), `begin` and `end` (TimeSpan), and each ExtendedData `Data` value and `SchemaData`/`SimpleData` by its name, all as text exactly as the file holds it, for detection to type. Its first geometry goes to the `geometry` column: Point, LineString, Polygon (outer boundary first), a lone LinearRing as a LineString, and MultiGeometry as a multi-part geometry when its members are all of one kind, otherwise a GeometryCollection; positions are longitude, latitude and altitude, and a coordinate that is not a number or not finite becomes null for the validity check to report. The CRS is `OGC:CRS84` (`kml-specification`, `high`), which the KML specification fixes. Styles, tracks and models are not read. The TypeScript reader streams a KML file through saxes and reads a KMZ in memory; the native engine reads the document whole with its own XML parser, so both cap a document at 512 MiB. The sniff reads the document's first MiB, and what that cuts off is left unread, not refused, in both engines. Both give the same rows, detections and messages.

**Shapefile import (slice 3, FR-IMP-02).** A Shapefile is several files, and a file import takes one, so a Shapefile is imported as a ZIP archive holding it: a ZIP whose local headers in the first 64 KiB name a `.shp`, `.shx`, `.dbf`, `.prj` or `.cpg` is a zipped Shapefile, and a bare `.shp` (the file code 9994) is recognised and refused with the fix to zip its files together. The `.shp` is the archive's first at the root, else its first anywhere, and its `.dbf`, `.prj` and `.cpg` share its name in any case; the archive is read in memory, the `.shp` and `.dbf` together up to 1 GiB. Each record is a row located as `record <n>` (0-based), as many as the longer of the two files holds: the `.dbf` fields in order (character fields without their padding, numbers as their text, logical fields as booleans, dates as dates) and the shape in the `geometry` column. Points, multipoints, polylines (one part a LineString, more a MultiLineString) and polygons, whose rings are grouped as the format orders them (a clockwise ring starts a polygon, the anticlockwise rings after it are its holes); Z types keep their heights, measures are not read, a multipatch has no shape. The text is decoded as the `.cpg` says (UTF-8, or windows-1252 for its names and ISO-8859-1), else as the `.dbf` language driver says, else as UTF-8 when every text field is valid UTF-8, else as windows-1252 (assumed). The CRS (`shapefile-prj`) is the registry CRS whose ESRI WKT the `.prj` is (`high`), else the EPSG authority it ends with (`high`), else the registry CRS of its ESRI name (`medium`), else unknown; recorded, never applied. A Shapefile package exported by either engine imports back unchanged, which the parity suite checks.

**GeoPackage import (slice 3, FR-IMP-02).** An SQLite database whose header holds the application ID of GeoPackage 1.2 and later (`GPKG`), 1.0 (`GP10`) or 1.1 (`GP11`) is a GeoPackage (`high`); another SQLite database is read as one too, with `medium` confidence under the `.gpkg` extension and `low` otherwise, and is refused if it has no `gpkg_contents` table. The file is read with the SQLite reader of decision D-16: in memory in Lite, up to 1 GiB, and a page at a time in the native engine. The layer is the table the format options name (`geopackage: { layer, geometry }`), else the first table `gpkg_contents` lists as features, else the first it lists as attributes; the `layer` detection names every table of data and the one read. Each row is located as `feature <n>`, its feature ID (the table's rowid), so a deleted feature leaves a gap and lineage points at the feature a GIS shows. Its fields are the table's columns but the feature ID and the geometry: whole numbers as numbers (one beyond 2^53 as its exact digits), 0 and 1 in a BOOLEAN column as booleans, reals as numbers (a whole number SQLite stored as an integer for a REAL column is a real, as SQLite reads it), text as text (dates and date-times as their text, which detection types) and blobs as hexadecimal text, as for FlatGeobuf; a record written before a column was added gives it no value. The geometry goes to the `geometry` column as GeoPackageBinary holds it, in either byte order and with any envelope, heights kept and measures dropped, a number that is not finite as null and -0 as 0; a table of attributes has no geometry column. The encoding comes from the SQLite header (UTF-8, UTF-16LE or UTF-16BE, `high`); the CRS (`geopackage-srs`) is the layer's row of `gpkg_spatial_ref_sys`: its EPSG code when the organisation is EPSG in any case (`high`), else the EPSG authority its WKT ends with (`high`), else `unknown` (`low`), as for the undefined systems −1 and 0; recorded, never applied. The row count of the preview is exact: the leaves of the table's b-tree are counted without reading their records. A damaged file, a geometry that does not read and a feature ID that is no row location are refused with the fix to save the layer again from the GIS. The native engine reads it with the same rules and the same messages, and the messy-file library holds two GeoPackages written by SQLite itself (section 13). The GeoPackages both engines export read back the same in both, which the parity suite checks with damaged and unusual files.

**FlatGeobuf import (slice 3, FR-IMP-02).** The marker `fgb` with major version 3 is FlatGeobuf, whatever the extension. The header gives the columns, in order, and the CRS by EPSG code (`flatgeobuf-header`, `high`; `unknown`, `low`, when it records none or another authority), recorded and never applied; the feature count gives the exact row count of the preview. Each feature is a row located as `feature <n>` (0-based): its values keep their stored types (numbers, booleans), text stays text, JSON values are JSON text, a whole number beyond 2^53 its exact digits and binary values hexadecimal text; its geometry goes to the `geometry` column as the file holds it, positions with their heights when the header declares them, except that a number that is not finite becomes null (the validity check reports it) and -0 becomes 0, as for GeoJSON. Measures and times are not read. The import streams the file one feature at a time and passes the spatial index through unread; the sniff reads the header, then jumps past the index to the features of the next MiB. The native engine reads it with the same rules and the same messages, and the messy-file library holds a file written by an encoder independent of the product's writer (its tables before their vtables, a packed R-tree index, values out of column order).

**GeoTIFF import (slice 3, FR-IMP-02; decision D-32).** A file that starts with a TIFF header (`II*\0` or `MM\0*`, or BigTIFF's `II+\0` or `MM\0+`) is a GeoTIFF, whatever its extension. A Cloud Optimized GeoTIFF is a tiled GeoTIFF whose directories and overviews come first, and is read the same way. Both engines read it with a reader of our own (`src/formats/geotiff`, and `geotiff.rs`, a port of it): classic TIFF and BigTIFF in either byte order, strips or tiles, chunky or planar samples of 1 to 64 bits (unsigned and signed whole numbers, 32- and 64-bit floating point), uncompressed or compressed with LZW, Deflate or PackBits, with the horizontal or the floating-point predictor. Deflate is decompressed by fflate in the TypeScript engine and by miniz_oxide in the native one, each only to the size the chunk must have; LZW, PackBits and the predictors are our own in both. JPEG, JPEG 2000, LERC, LZMA, Zstandard and the fax codings are refused (`FORMAT_UNSUPPORTED`) with the fix to save the file again with Deflate. A file that does not parse (a directory loop, a chunk cut short, damaged LZW or Deflate data, complex samples, a fraction where a whole number belongs) is refused (`PARSE_FAILED`) with the fix to export it again. Each cell with data in at least one band is a row: `row`, `column`, the centre of the cell in the file's coordinates, then `band_1`, `band_2`… The image read is the full resolution unless it is over the limits, else the largest overview within them; the user can choose any overview in the preview (`geotiff: { image }`). The preview lists the images, the bands and how they are stored, the no-data value, how the cells are placed, the CRS from the GeoKeys (`geotiff-keys`), the column types and roles the file declares and, when the sniff read every cell, the exact row count.

---

## 7. Data model

### 7.1 Identity

| Concept        | Representation                                                                                                                                                                   |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project        | `ProjectId` `p_` + 16 hex characters, from the injected `IdSource` (seeded in tests)                                                                                             |
| Original file  | `FileId` = full SHA-256 of its bytes (content address)                                                                                                                           |
| Dataset        | `DatasetId` `d1`, `d2`, … in order of `source.add` audit entries                                                                                                                 |
| Column         | `ColumnId` `c0`…`cN` by source position. Derived columns are `c3~kPa`.                                                                                                           |
| Row            | `RowId` = 0-based data-row ordinal in the original, never reused or renumbered. Filters produce row sets.                                                                        |
| Source locator | Per row: CSV physical line (1-based, correct even with quoted newlines), XLSX sheet row (1-based; for sheets read as one, the sheet's position among them × 10,000,000 + its sheet row, decision D-48), GeoJSON feature index, JSON record index (JSON Lines: the 1-based line), Parquet row index or a GeoTIFF cell's row × 65,536 + its column (decision D-32). Rendered as `line 1042`, `Sheet1!C17`, `feature 12`, `record 12, key "rate"`, `row 12, column "rate"`, `cell at row 3, column 7, band 2`. |
| Issue          | `IssueId` = `I-` + the first 12 hex characters of SHA-256(`ruleId                                                                                                                | datasetId | sorted columnIds`). Stable across re-runs, which is the basis for recipes later (FR-RCP-02). |
| Step           | `StepId` `s1`, `s2`, … per project                                                                                                                                               |
| Audit entry    | `AuditSeq` 1, 2, …                                                                                                                                                               |

### 7.2 Values and types

| Logical type | Column storage (slice 1)                         | API `CellValue`                            |
| ------------ | ------------------------------------------------ | ------------------------------------------ |
| `string`     | `string[]`                                       | `string`                                   |
| `integer`    | `Float64Array` + validity bitmap (exact to 2^53) | `number`                                   |
| `number`     | `Float64Array` + validity bitmap                 | `number` (always finite)                   |
| `boolean`    | `Uint8Array` + validity                          | `boolean`                                  |
| `date`       | `Float64Array` days since 1970-01-01             | `{ date: 'YYYY-MM-DD' }`                   |
| `datetime`   | `Float64Array` ms since epoch, UTC               | `{ datetime: 'YYYY-MM-DDTHH:mm:ss.sssZ' }` |
| `geometry`   | array of GeoJSON geometry objects                | `{ geometry: Geometry }`                   |

- **Failed values.** A value that does not parse into its column type becomes null in the typed vector. **Its raw text is kept** in a sparse per-column `raw` map and raises `TW-DQ-004`; nothing is lost silently.
- **Null markers.** Values matched as null markers keep their raw text too, and raise `TW-DQ-006`.
- **Below-detection-limit text.** Text such as `<0.5` or `ND` is kept as raw text, flagged `TW-DQ-007` and never treated as zero (this anticipates FR-MET-06).
- **Inference.** Type inference samples the first 10,000 rows. Later values that do not fit go to the raw map; there is no second pass.
- **Identifiers.** Columns with leading zeros (`0012`) stay text.

### 7.3 Detections

```ts
interface Detection<T> {
  value: T;
  confidence: "high" | "medium" | "low";
  assumed: boolean;
  source: "detected" | "default" | "user";
  method: string;
  evidence: string;
  overriddenBy?: AuditSeq;
}
```

- `assumed` is true whenever confidence is not `high` or the value is a default.
- At import the engine appends one `detection.assume` audit entry per dataset (system actor `detector`) listing every assumption, and raises `TW-IMP-005`.
- The UI shows an "assumed" badge on every assumed detection: in the import preview, the grid header and the Properties panel.
- A column whose name says IMO and whose values all have seven digits holds the IMO numbers of ships, so its role is an identifier, although a ship's number comes again with each of its voyages (decision D-57).
- An override is a `detection.override` decision with a reason.
  - Interpretation-only overrides (name, type, unit, role, null markers, date format, timezone, CRS) re-parse that column in place.
  - Structural overrides (encoding, delimiter, header row, sheet, table block) are accepted only before the first edit on that dataset. After that they create a new dataset from the same original, and the reason states this.
  - Choosing another sheet or table of a workbook, in the import settings or as an override, reads that table with the header rows and columns layout detection found for it, so the choice needs no other setting; a sheet without a table gives no columns. Header rows and columns given for the detected sheet and table are taken as given, and the preview names the columns as the import's TW-IMP-003 note does. The sheets read as one and the totals rows left out (decision D-48) are structural overrides too.
  - **Native engine (slice 2).** Both engines plan the dataset again from its original the same way: an interpretation-only override changes the column's plan, a structural one plans the whole file again with the new setting. Each override is worked out before its entry is appended, so a file that cannot be read that way leaves no entry. The native engine reads the original again only where values change. Name, unit, role, time zone and CRS change only the plan. Type, null markers and date format parse the file again into the same rows, keeping edits, exclusions and issues. A structural override reads new rows, so the edits, exclusions and issues of the old rows go; the engines refuse it while the dataset has any of them. The checks run again after each override once they have been run on the dataset.

**Mapping templates (FR-IMP-06, slice 2, protocol 0.4).** A recurring file from the same source system should not need the same corrections every time. The user saves a dataset's columns as a named template: for each column read from the source, its header cells and how it is read (name, type, unit, role, null markers, date format, time zone). A template holds no values and belongs to the user, not the project. The browser edition keeps templates in one file in the origin-private file system, so they survive reloads; a stored entry that fails its schema is left out. Saving under an existing name replaces that template; its ID is `mt_` and the first 12 hex characters of the SHA-256 of the name.

- **Matching.** The preview applies the template every one of whose columns is found in the file by exact header text (repeated headers matched in source order). With several, it picks the one covering most columns, then the most recently saved. Format does not matter, so a template saved from a CSV export also fits the same system's Excel export.
- **Applying.** A template overrides only what detection got differently. The preview shows those columns with a "template" badge and the evidence "From the mapping template …", and the user can decline the template or apply it again. Assumptions the template settles are no longer assumed.
- **Recording.** On import, each change the template makes is its own `detection.override` decision whose reason names the template and its ID, recorded before the user's own changes. A project therefore replays without the template store, and the audit log shows what was detected, what the template set and what the user chose.

### 7.4 Schemas

`TableSchema` holds:

- the dataset ID and name;
- the source (file ID, name, format, sheet);
- the row count;
- the columns (`ColumnSchema`: ID, name, original header cells, source index, and detections of type, role, unit, null markers, date format, timezone and decimal separator, plus quantity kind and `derivedFrom`);
- the CRS detection;
- the geometry column;
- the `partial` flag.

### 7.5 Units

- `src/units/registry-2027.1.json` holds 136 units. Each unit has:
  - a code, a label and aliases;
  - a quantity kind;
  - `toSI` factor and offset, and an `exact` flag;
  - a convention tag (`gauge`, `std-60F-14.696psia`, `std-15C-101.325kPa`, `std-0C-101.325kPa`, `std-20C-101.325kPa`);
  - a citation (NIST SP 811 Appendix B, SI Brochure, API MPMS for the barrel, GOST 2939 for the conditions of 20 °C).
- A released registry is never edited; a change is a new release. Release 2026.2 (decision D-53) adds 27 units and some names to the 77 units of release 2026.1 and changes none of them. Release 2026.3 (decision D-54) adds 11 units and two names to those. Release 2026.4 (decision D-56) adds `%/d`, for a share per day. Release 2027.1 (decision D-57) adds 20 units for a mass of CO₂ equivalent, and for that and any other mass for each unit of energy. The first release stays for its names: work recorded before decision D-53 is read by them again, so a project keeps the columns it was saved with (section 3.42).
- The SHA-256 of the registry file is recorded in every project and export manifest.
- A conversion produces a `ConversionMethod` `{from, to, fromFactor, fromOffset, toFactor, toOffset, formula, source, registryVersion}`, computed through SI: `y = ((x·fF + oF) − oT) / fT`.
- Hard guards in slice 1:
  - different dimensions → `UNIT_DIMENSION`;
  - standard volumes at different reference conditions → `UNIT_CONVENTION`, which is FR-CNV-03: no calculation mixes conventions, and none converts between them silently. Since decision D-53 this holds as well for calorific values by volume and densities, at two reference conditions or where one side states none;
  - gauge ↔ absolute pressure → `UNIT_GAUGE_ABSOLUTE`;
  - temperature _differences_ are separate units from absolute temperatures.

### 7.5a Conventions (slice 4, FR-CNV-01, FR-CNV-02)

A project records the conventions it works to: `Conventions = { standardConditions, energyUnit, combustionTemperature, meteringTemperature, tonneToEnergy }`. Each is chosen from a closed list or left unset, never assumed:

- standard conditions: `std-60F-14.696psia`, `std-15C-101.325kPa`, `std-0C-101.325kPa` or `std-20C-101.325kPa` (since protocol 0.51), the tags the unit registry gives standard volumes;
- energy unit: MMBtu, GJ or kWh;
- combustion reference temperature: 25, 20, 15.55 (60 °F), 15 or 0 °C; metering reference temperature: 20, 15.55, 15 or 0 °C, the reference temperatures of ISO 6976:2016;
- a tonne-to-energy factor `{ factor, unit, source }`: greater than 0, in MMBtu/t, GJ/t or kWh/t, with the source that states it (such as a contract clause), up to 200 characters.

They are set together by the decision `set_conventions` (protocol 0.10) with a reason, logged as `project.conventions` with the old and new values, revertible, and replayed when a project opens; `ProjectSummary.conventions` holds them. A set equal to the current one is refused. The status bar shows them in a few words (the full statement is its tooltip), the project's properties state them, File › Conventions… sets them, and an export package states them when at least one is set: the manifest's `conventions` member and the README's `CONVENTIONS:` line. Both engines validate them with the same rules and messages (`conventions.ts`, `conventions.rs`) and the parity suite compares the entries, the refusals, a revert, the export statement and a reopened project. Conventions per contract and per rule-pack, and the refusal to mix conventions in one calculation, are decision D-23 (section 3.12). A gas-properties step must have the combustion and metering temperatures its dataset works to, and a change that would leave one at others is refused (decision D-53, section 3.42). The same holds for an LNG-energy step and its unit of energy, where a convention of kWh allows MWh too (decision D-54, section 3.43).

### 7.5b Methane technologies and dataset roles (R1, FR-MET-01, FR-MET-02, FR-MET-13)

A project holds its technology library: `MethaneTechnology = { id, name, platform, temporalCoverage, scale, detectionThreshold, quantificationUncertainty, siteLevel, references, note }`, where the platform is fixed, aircraft, drone, vehicle, satellite or handheld; the coverage continuous or snapshot; the scale source or site; the threshold `{ low, high }` in kg/h or null; the uncertainty ± percent at 95% confidence or null. It starts as the built-in library (`src/methane`, decision D-34, section 3.23), changes by the decision `set_technology` (protocol 0.25), is logged as `project.technology` and is replayed when a project opens. `ProjectSummary.methane` holds `library` (the built-in file's version, SHA-256 and technologies) and `technologies` (the project's). Both engines check a technology with the same rules and messages (`src/model/methane.ts`, `methane.rs`).

A dataset can have a methane role: `MethaneRole = { kind, site, asset, source, rate, uncertainty, time, hours, wind, technology }`, where the kind is inventory, locations, measurements or operations, the eight columns are the dataset's column IDs, of columns read from the file or made by a step, or null, and the technology is a library technology's ID for measurements, null otherwise (decision D-35, section 3.24). A role of the operations kind may have one member more, `signal = { column, equipment, condition }`, the readings that say when a site's equipment ran, the column that names the equipment or null, and what a reading means, `{ test: 'states', running, stopped }` or `{ test: 'above' | 'at-least' | 'below' | 'at-most', value, unit }` (protocol 0.48, decision D-50, section 3.39); `getColumnStates(datasetId, columnId)` gives `{ states: { state, rows }[], count, empty }`, the states a column holds. It is set by the decision `set_methane_role` (protocol 0.26; the rate, uncertainty, time and hours columns and the operations kind 0.27; the wind direction column of measurements, degrees the wind blew from, 0.32, decision D-38), logged as `dataset.methane`, replayed when a project opens (an entry of 0.26 with the four new columns unset, one before 0.32 with no wind column, and one with no run signal without the member) and held in `DatasetSummary.methaneRole`. `getMethaneHierarchy` returns `MethaneHierarchy = { datasets, sites, truncated, conflicts, conflictCount }`: each dataset with a role and the rows of its working stage; the sites, each with its assets and the sources at the site itself, every one with `in`, the datasets that name it and on how many rows; and the conflicts, each `{ kind, level, site, names, assets, rows }`, where `rows` gives, for each dataset, the rows' count and the first ten row IDs. The hierarchy itself is in `src/methane/hierarchy.ts` and `methane.rs`.

A project can hold reconciliation settings: `ReconciliationSettings = { from, to, inventoryUncertainty, iterations, seed }`, the period's first and last days as YYYY-MM-DD (whole days in UTC, at most 3,660), the uncertainty of an inventory rate whose row states none (± percent at 95% confidence, above 0 and at most 1,000), the number of Monte Carlo draws (100 to 100,000) and their 32-bit seed (decision D-36, section 3.25). They are set by the decision `set_reconciliation` (protocol 0.28), logged as `project.reconciliation`, replayed when a project opens and held in `ProjectSummary.methane.reconciliation`, null until set. Both engines check them with the same rules and messages (`src/model/reconciliation.ts`, `reconcile.rs`).

`reconcile` (protocol 0.29) starts a job of kind `reconcile` whose result is `Reconciliation = { settings, periodHours, draws, sites, totals, datasets, attribution, coverage }` (decision D-36, section 3.25). Each site is `{ site, status, inventory, measured, gap, ratio, agreement, sources, visits, measurements, nonDetects, operatingHours, unknownHours, operatingFraction, sensitivity, screening }`, where the status is compared, not-measured, not-in-inventory or screening-only, each of the four results an `Estimate = { value, low, high }` in kg/h (the ratio without a unit) or null, the agreement agree, higher or lower for a compared site, and the sensitivity `{ nonDetectsAtZero, nonDetectsAtThreshold, operatingAllPeriod }`. `unknownHours` (protocol 0.48) is the hours of the period for which the site's run signals do not say whether it operated, or null when no reading of them counts for it (decision D-50, section 3.39). The totals, null when no site is compared, give the compared sites' count, the four results, the agreement and the sensitivity. Each dataset with a role but locations is `{ datasetId, name, kind, use, rows, counted, skipped, notes, problem }`: what it was used as (inventory, measurements, screening, operations or unused), the rows read and counted, the rows left out by reason and the rows noted, given an assumed uncertainty or attributed to a site, and why it was not used, with the template of the message (`problemText`). `attribution` (protocol 0.34) is `{ settings, places }`, the attribution settings measurements that name no site were attributed by and how many sites, assets and sources the locations place, or null when the project has none (decision D-38, section 3.27). `coverage` (protocol 0.35) is `{ packs, checks }`: the packs whose coverage rules were checked, the OGMP pack and then the installed packs that hold any, each `{ id, version, sha256 }`; and for each coverage rule, in the packs' order and then the rules', `CoverageCheck = { packId, packVersion, ruleId, ruleVersion, severity, title, explanation, source, findings, findingCount }`, each text with its template beside it (`titleText`, `explanationText`, `sourceText`), and its first `MAX_COVERAGE_FINDINGS` (1,000) findings `{ site, message }`, the site null for a finding about the sites together, the message with its template and values (`messageText`) (decision D-39, section 3.28). The arithmetic is in `src/methane/reconcile.ts`, the reading of the rows in `src/engine/reconcile.ts`, and both in `reconcile.rs`; the coverage in `src/engine/coverage.ts` and `coverage.rs`.

`exportMethane({ output, baseName?, target? })` (protocol 0.36) starts a job of kind `export` whose result is `MethaneExportResult = { exportId, ok, packageName, packageSha256, size, bytes?, path?, manifest, validation }`, the package of an output of the methane reconciliation, `reconciliation-report`, `ogmp-workbook` (protocol 0.37) or `verifier-package` (protocol 0.38), worked out again from the project's rows and read back before it is offered (decision D-40, section 3.29). `MethaneExportManifest = { format, formatVersion, exportId, createdAt, appVersion, owner, output, project, reconciliation, datasets, technologies, rulePacks, openWarnings, files, validation, auditHead }`, where the reconciliation is `{ settings, periodHours, draws, sites, compared, investigations, sha256 }`, each dataset `{ id, name, kind, technology, use, rows, counted, source }`, with `runSignal = { column, time, equipment, condition }`, its columns by name, when its role has a run signal (protocol 0.48, decision D-50), the technologies `{ library: { version, sha256 }, count, sha256 }`, the open warnings `{ findings, datasets, sites }` and each file `{ path, size, sha256, role }`, its role `report`, `workbook`, `reconciliation`, `technologies`, `rows`, `original`, `readme` or `audit`. An `ExportRecord` of such an output has the output as its `profile` and no `datasetId`.

`getReconciliationSite(site)` (protocol 0.30) gives `ReconciliationSiteRows = { site, sources, sourceCount, visits, visitCount, detections, detectionCount, operations, signals, skipped }`, the rows behind one site read by the reconciliation's rules (decision D-36, section 3.25). A source is `{ datasetId, rowId, source, rate, uncertainty, note }`, the note why its uncertainty was assumed or null; a visit `{ datasetId, technology, day, rate, rows, nonDetects, groups }`, each group `{ source, rate, rows, nonDetects, attributed, rowIds }`, `attributed` counting its rows attributed to the site; a detection `{ datasetId, technology, rowId, day, rate, attributed }`, `attributed` saying whether it was (protocol 0.34, decision D-38); operating hours `{ datasetId, hours, rows, rowIds }` for each dataset; what its run signals say, `{ running, unknown, equipment, equipmentCount }`, or null when no reading of them counts for the site (protocol 0.48, decision D-50), each piece of equipment `{ datasetId, name, running, stopped, rows, rowIds, longest, longestRow }` for each dataset, in hours, `longest` the longest time one reading holds in the period and `longestRow` its row; and the rows left out `{ datasetId, reason, rows, rowIds }` for each dataset and reason. Rates are in kg/h and days YYYY-MM-DD. The lists give their first `MAX_SITE_ITEMS` (1,000) items and the counts all of them; `rowIds` the first `MAX_SITE_ROW_IDS` (10).

A project holds the investigations of its sites' gaps: `Investigation = { site, cause, explanation, adjustment, uncertainty }`, the site as the datasets name it (at most 200 UTF-16 code units), the cause `missing-source`, `inventory-rate`, `intermittent`, `measurement`, `attribution` or `other`, what was found (at most 1,000), the adjustment to the site's inventory in kg/h (below zero lowers it, 0 adjusts nothing) and its uncertainty in ± percent at 95% confidence, or null (decision D-37, section 3.26). They are set one site at a time by the decision `set_investigation` (protocol 0.31), given null to remove one, logged as `project.investigation`, replayed when a project opens and held, at most 1,000 in their sites' order, in `ProjectSummary.methane.investigations`. A reconciliation's site has `adjusted = { adjustment, uncertainty, inventory, gap, ratio, agreement }`, its results after its investigation's adjustment, or null; the `Reconciliation` has `adjustedTotals = { sites, inventory, measured, gap, ratio, agreement }`, null unless an adjustment reaches a site that was measured. Both engines check investigations with the same rules and messages (`src/model/reconciliation.ts`, `reconcile.rs`).

A project can hold attribution settings: `AttributionSettings = { radius, near, windTolerance }`, the radius within which a site, asset or source is a candidate for a measurement (metres, above 0 and at most 50,000), the near distance within which a candidate counts whatever the wind (metres, from 0 to the radius) and how far either side of the direction the wind blew from a farther candidate may lie (degrees, above 0 and at most 90) (decision D-38, section 3.27). They are set by the decision `set_attribution` (protocol 0.32), logged as `project.attribution`, replayed when a project opens and held in `ProjectSummary.methane.attribution`, null until set. Both engines check them with the same rules and messages (`src/model/attribution.ts`, `attribution.rs`).

`attribute()` (protocol 0.33) starts a job whose result is `Attribution = { settings, places, datasets, counts, rows, truncated }` (decision D-38, section 3.27): the settings it worked to; how many sites, assets and sources the locations place; each dataset with a locations or a measurements role, `{ datasetId, name, kind, rows, places, noName, noPosition, named, attributed, ambiguous, unattributed, invalidWind, problem }`, where `problem` says why it was not read or why its rows have no position, with its template in `problemText`; `counts = { rows, attributed, ambiguous, unattributed, notPlaced }` over every measurement row that names no site; and the first `MAX_ATTRIBUTED_ROWS` (10,000) of those rows, by dataset in the project's order and then in row order. A row is `AttributedRow = { datasetId, rowId, status, site, asset, source, windFrom, at, candidates, candidateCount, countedCount }`: its status `attributed`, `ambiguous`, `unattributed` or `not-placed`; the site, asset and source every counted candidate shares, or null; the wind direction read, or null; its point as `[longitude, latitude]`, or null; and its `MAX_ROW_CANDIDATES` (10) nearest candidates with how many there are and how many count. A candidate is `AttributionCandidate = { site, asset, source, datasetId, rowId, distance, bearing, offWind, wind, counted, to }`: what it places, the locations row nearest of those that place it, the distance in metres and the bearing in degrees to that row's nearest point `to` (no bearing at 0 m), the angle between the bearing and the wind (null without both), and `wind`, why it counts or not: `near`, `upwind`, `no-wind` or `not-upwind`. The arithmetic is in `src/methane/attribution.ts` and `attribution.rs`, the reading in `src/engine/attribution.ts` and `attribution.rs`.

### 7.6 CRS

`CrsRef = { code: 'OGC:CRS84' | 'EPSG:4326' | 'EPSG:<n>' | 'unknown'; source: 'rfc7946-default' | 'geojson-crs-member' | 'flatgeobuf-header' | 'kml-specification' | 'shapefile-prj' | 'geopackage-srs' | 'geotiff-keys' | 'assumed-latlon' | 'user' }` is held at dataset level.

- GeoJSON defaults to CRS84 (high confidence).
- A legacy `crs` member is recorded and raises `TW-GEO-004` if it is not WGS84.
- CSV latitude/longitude columns are assumed WGS84 and marked assumed. An abbreviated name (`lat`, `lon`, `long`) counts only when the column has no unit, and is less certain when a value lies outside ±90 or ±180. `lng` counts only beside a column named for the latitude, because LNG is also liquefied natural gas (decision D-54).
- Slice 1 detects and records CRS but **does not transform** it. GeoJSON export of non-WGS84 data is refused with a fix hint (`TW-EXP-003`).
- Slice 3 adds the `transform_crs` step between the systems of the CRS registry, computed to the same bits in both engines (decision D-15). After it, the views hold the target CRS with source `user` and method `transform`.
- `getPlaces` (protocol 0.8) gives where a stage's rows are, for the map: each row's geometry of a valid shape, or the point of its numeric longitude and latitude (easting and northing) columns, as WGS 84 longitude and latitude, transformed from the stage's CRS by the same code as the step when it is another. The first `limit` placed rows come in row order (50,000 unless asked, at most 100,000), with the count of rows placed, whether positions were transformed, and, when nothing can be placed (CRS not known or outside the registry, no coordinates), the reason and the fix. A geometry with a position outside what the CRS holds is not placed. Protocol 0.9 adds an optional `bbox`, `[west, south, east, north]` in WGS 84 degrees: only rows whose box meets it are given, and `matched` counts them; a box that is not four finite numbers in order is refused with a fix. Both engines give the same answer, bit for bit.
- `getDensity` (protocol 0.9) counts a stage's placed rows in the Web Mercator grid of 2^`level` by 2^`level` cells (level 0 to 22), numbered as map tiles are, each row at its point or the centre of its geometry's box, inside the optional `bbox`. It gives the cells with a count in key order, the rows placed and counted, and the box of every placed row, with the same reasons as `getPlaces` when nothing can be placed. A row's cell is found with the exact functions of decision D-15, so a point on a cell edge falls in the same cell in both engines; the conformance suite compares levels 0, 5, 12 and 22, with and without a box.
- `getSeries` (protocol 0.20) gives the points a chart draws: 1 to 6 number columns of a stage against a date, date-time or number column, in an optional range, the matched rows ordered by x and then row ID. A column with more than four numbers per span keeps each span's first, least, greatest and last number, and a line breaks where a matched row between two kept points has no number (decision D-31, section 3.20). Both engines give the same answer, bit for bit.

### 7.7 Issues

Issues are grouped per (rule, dataset, columns), with affected rows held as a set. A million missing values is one issue with drill-down.

| Field             | Meaning                                                                                        |
| ----------------- | ---------------------------------------------------------------------------------------------- |
| `scope`           | `rows`, `column` or `dataset`                                                                  |
| `counts.flagged`  | Every row ever flagged by this issue during the session's check runs                           |
| `counts.open`     | Currently flagged rows minus accepted rows                                                     |
| `counts.accepted` | Currently flagged and accepted with a reason                                                   |
| `counts.excluded` | Flagged rows that were excluded                                                                |
| `counts.fixed`    | Previously flagged, no longer flagged, not excluded (typically corrected by an edit)           |
| `status`          | `resolved` when open = 0; `open` when nothing is decided or fixed; otherwise `partly_resolved` |

Checks run on the **working view**: base data + edits + unit conversions and coordinate transformations, minus excluded rows. Filters and column selection are output steps and do not affect checks. After a `cell.edit`, the engine re-runs the rules that apply to that column plus dataset-level rules.

**Data health score (FR-VAL-05, slice 2, protocol 0.3 `getHealth`).** A dataset's score is the share of its rows that no open error or warning concerns: `100 × (rows − affected) / rows`, rounded down to one decimal, where `rows` excludes excluded rows and a row is affected when it is open (neither accepted nor excluded) in at least one `rows`-scope issue of severity error or warning. Notes never count. Rounding down means 100 is shown only when nothing is open. The same formula gives one score per data category (completeness, uniqueness, validity, range, units, time, spatial, import), each with its affected rows and its number of open issues of any scope, so a column-level finding such as an unknown unit is listed without moving a row score. Before checks have run the scores are null. Both engines compute it from the same issue register and agree exactly (conformance suite).

### 7.8 Rule catalogue (slice 1)

Pack `tracewell.generic-dq` 0.1.0 (data rules):

| ID                                                                                                                        | Check primitive         | Severity |
| ------------------------------------------------------------------------------------------------------------------------- | ----------------------- | -------- |
| TW-DQ-001 missing values                                                                                                  | `not_null`              | warning  |
| TW-DQ-002 duplicate rows                                                                                                  | `duplicate_rows`        | warning  |
| TW-DQ-003 duplicate key (id + time)                                                                                       | `duplicate_key`         | error    |
| TW-DQ-004 value does not fit column type (raw text kept)                                                                  | `type_conformance`      | warning  |
| TW-DQ-005 physically impossible value (T < 0 K, absolute pressure < 0, negative amounts, fraction outside 0–1 or 0–100 %) | `physical_range`        | error    |
| TW-DQ-006 null marker converted                                                                                           | `null_marker`           | note     |
| TW-DQ-007 below-detection-limit text kept, not zero                                                                       | `below_detection_limit` | note     |
| TW-UNIT-001 measure column without a recognised unit                                                                      | `unit_known`            | warning  |
| TW-UNIT-002 mixed units inside a column                                                                                   | `unit_consistent`       | error    |
| TW-TIME-001 duplicate timestamps (per asset)                                                                              | `ts_duplicate`          | error    |
| TW-TIME-002 timestamps out of order                                                                                       | `ts_order`              | note     |
| TW-TIME-003 gap larger than k × median step (k = 3)                                                                       | `ts_gap`                | warning  |
| TW-TIME-004 timezone not specified (UTC assumed)                                                                          | `tz_specified`          | note     |
| TW-TIME-005 ambiguous day/month order                                                                                     | `date_ambiguous`        | warning  |
| TW-TIME-006 flatline (≥ 6 identical consecutive values)                                                                   | `flatline`              | warning  |
| TW-TIME-007 spike (Hampel filter, window 7, k = 3; Hampel 1974, Pearson 2002)                                             | `spike`                 | warning  |
| TW-GEO-001 invalid geometry                                                                                               | `geometry_valid`        | error    |
| TW-GEO-002 coordinates outside the valid range                                                                            | `coord_range`           | error    |
| TW-GEO-003 probable latitude/longitude swap                                                                               | `latlon_swapped`        | warning  |
| TW-GEO-004 CRS undeclared or not WGS84                                                                                    | `crs_wgs84`             | warning  |
| TW-GEO-005 outside the project area (only if an area is set)                                                              | `within_area`           | warning  |
| TW-GEO-006 missing geometry                                                                                               | `geometry_present`      | warning  |

Pack `tracewell.generic-dq` 0.2.0 (R2, decision D-47) holds the same rules, with one more after TW-TIME-007. Release 0.1.0 is kept beside it, unchanged, for the projects that run it:

| ID                                                                                                                        | Check primitive         | Severity |
| ------------------------------------------------------------------------------------------------------------------------- | ----------------------- | -------- |
| TW-TIME-008 clock change in times without a time zone (a step that skips or repeats a zone's change)                      | `clock_change`          | warning  |

Pack `tracewell.generic-dq` 0.3.0 (R2, decision D-49) holds the rules of 0.2.0, with two more after TW-DQ-007. Releases 0.1.0 and 0.2.0 are kept beside it, unchanged, for the projects that run them:

| ID                                                                                                                        | Check primitive         | Severity |
| ------------------------------------------------------------------------------------------------------------------------- | ----------------------- | -------- |
| TW-DQ-008 reading marked bad by its source (an OPC DA quality or a quality word of level bad, or not a quality)          | `source_quality`        | error    |
| TW-DQ-009 reading marked uncertain by its source (an OPC DA quality or a quality word of level uncertain)                 | `source_quality`        | warning  |

Pack `tracewell.system` 0.1.0 and 0.2.0 (raised by the engine; messages and explanations are kept as data). Release 0.2.0 (R2, decision D-48) says that one table of a sheet was imported, not the first; its rules are otherwise those of 0.1.0, which is kept beside it, unchanged:

| ID         | Meaning                                                           |
| ---------- | ----------------------------------------------------------------- |
| TW-IMP-001 | Ragged row                                                        |
| TW-IMP-002 | Additional table found in a sheet (one imported, others listed)   |
| TW-IMP-003 | Multi-row header flattened                                        |
| TW-IMP-004 | Encoding assumed                                                  |
| TW-IMP-005 | Low-confidence detections applied (assumed)                       |
| TW-IMP-006 | Partial import: file exceeds the browser memory budget            |
| TW-PRJ-001 | Original file checksum mismatch                                   |
| TW-PRJ-002 | Audit chain broken                                                |
| TW-PRJ-003 | Replay digest mismatch                                            |
| TW-PRJ-004 | Project entry checksum mismatch or unsupported format version     |
| TW-EXP-001 | Export read-back mismatch                                         |
| TW-EXP-002 | Format-limit substitution                                         |
| TW-EXP-003 | GeoJSON requires WGS84                                            |

Pack `tracewell.ogmp` 0.1.0 (R1, coverage OGMP 2.0 expects; checked by a reconciliation over its sites, not by check runs; decision D-39):

| ID                                                                                                        | Check primitive  | Severity |
| --------------------------------------------------------------------------------------------------------- | ---------------- | -------- |
| TW-OGMP-001 fewer sites measured than the sampling matrix starts at (10% of up to 100, 5% of up to 1,000) | `site_sampling`  | warning  |
| TW-OGMP-002 a gap outside its range, measured on fewer than 2 visits                                      | `site_follow_up` | note     |
| TW-OGMP-003 every measurement a non-detect, at thresholds above the inventory                             | `site_threshold` | warning  |
| TW-OGMP-004 detected by screening only                                                                    | `site_screening` | note     |

Every rule definition carries an ID, version, title, category, severity, column selector, check specification, message template, plain-language explanation and source citation (FR-VAL-01/03). An issue gives its rule's title, explanation and source, and its message, each with the template the interface translates (decision D-29, section 3.18).

Packs installed from signed `.twrules` files (slice 4, decision D-17) are defined the same way, choose their checks from the same primitives, and run after the built-in packs in the order they were installed. Coverage rules, the OGMP pack's and those of an installed pack, are not run by check runs: a reconciliation checks them over its sites (decision D-39).

---

## 8. Engine design (slice 1)

### 8.1 Event-sourced state

The audit log is the single source of truth. Project state is rebuilt by one reducer:

```text
state = fold(applyEntry, emptyState(projectId), auditLog)    // with originals available by FileId
```

| Entry                        | Effect in `applyEntry`                                            |
| ---------------------------- | ----------------------------------------------------------------- |
| `project.create`             | name, profile, unit system                                        |
| `source.add`                 | parse original with the recorded ImportSpec → dataset             |
| `detection.assume`           | record assumptions                                                |
| `detection.override`         | update the spec and re-parse the column (or create a new dataset) |
| `check.run`                  | run the recorded rule-pack versions on the working view           |
| `cell.edit`                  | set overlay(row, col) and re-check affected rules                 |
| `issue.accept`               | add rows to the issue's accepted set                              |
| `rows.exclude`               | add rows to the excluded set and re-check                         |
| `step.apply` / `step.remove` | update the step list                                              |
| `entry.revert`               | apply the compensating change                                     |
| `issue.comment`              | attach a comment                                                  |
| `issue.assign`               | set the issue's assignee (section 3.7)                            |
| `dataset.signoff`            | nothing: the stamps are read from the log (section 3.7)           |
| `project.area`               | set the project bounding box and re-check spatial rules           |
| `project.conventions`        | set the project's conventions (section 7.5a)                      |
| `export.create`              | add an export record                                              |
| `project.save`               | record the state digest                                           |

**Live operation uses the same reducer:** a decision is validated, appended (hashed) and then applied. Opening a `.twp` replays the log. Replaying and comparing dataset digests with the saved manifest is therefore a real proof, not a formality.

**Native engine (slice 2).** The native engine takes the review decisions: `edit_cell`, `accept_issue`, `exclude_rows`, `comment_issue`, `set_project_area`, `set_conventions` (slice 4) and `revert` of an edit, an acceptance, an exclusion, a project-area change or a conventions change. Validation, messages and entries are ported from `decisions.ts`, and one function applies an entry both live and during a replay, as `applyEntry` does. Each dataset has two DuckDB views over its working Parquet file: one of every row with the cell edits applied, for looking rows up by ID (issue occurrences), and one without the excluded rows, which the grid, the statistics, the checks, the exports and the digests read. The Overlay is a small table of new values per edited column, joined into the views, so a value edited to null stays apart from no edit; an edited cell's failed-parse text or null marker leaves the exceptions view the checks read, as `failedText` and `markerOf` say. A join may return rows out of order, so for a dataset with edits the readers that need row order (digests and export writers) add `ORDER BY __rid`; one without edits keeps the plain scan. The grid pages by position in the view; an exclusion only replaces the small table of excluded row IDs the view leaves out. An exclusion, a project-area change, or the revert of either, runs the dataset's checks again before the answer, as the TypeScript engine does; on a large dataset that is minutes, and moving it into a job is the next step. Steps are SQL too (`steps.rs`, ported from `views.ts`, `predicate.ts` and `convert.ts`): a unit conversion is a computed column added to the view of every row, operation for operation as `applyConversion` (y = ((x × fromFactor + fromOffset) − toOffset) / toFactor), chained in step order; the output view adds the filters as one `WHERE` and takes its columns from the last selection. Filter conditions keep the TypeScript semantics: every atomic comparison is `coalesce(…, false)`, so a comparison with null is false even under `not`, and dates and date-times compare as their canonical text. Conversions are refused with the same codes, messages and fixes (gauge against absolute pressure, measured against standard volumes, different dimensions or reference conditions). Previews, `applyStep` (a job), `removeStep` and the revert of a step behave as in the TypeScript engine, including the refusal to remove a step a later one depends on, and the grid, schema, statistics and exports read the working or the output stage accordingly; a project file records both digests. Detection overrides are refused with a reason until the native engine has them. The conformance suite takes the same decisions in both engines and compares the entries, issues, occurrences with the entries that decided them, rows, statistics, health, refusals and export.

### 8.2 Jobs

- Import, checks, step application, export, save and open are jobs.
- A job yields between batches (65,536 rows) and reports progress at most every 100 ms (`bytes` or `rows`).
- A job cancels through an `AbortSignal`. A cancelled import leaves no state; a cancelled check leaves the previous issues.
- A job pauses and resumes at the places where it reports progress, before it commits anything, and holds the project while it is paused (NFR-05, decision D-33, section 3.22). Steps, recipe runs and comparisons do not pause.

### 8.3 Check primitives and their future SQL

Each primitive has a TypeScript implementation now and a fixed SQL template for the native engine:

| Primitive                       | SQL template (native engine)               |
| ------------------------------- | ------------------------------------------ |
| `not_null`                      | `WHERE c IS NULL`                          |
| `duplicate_rows`                | `GROUP BY all columns HAVING count(*) > 1` |
| `duplicate_key`, `ts_duplicate` | `GROUP BY id, t HAVING count(*) > 1`       |
| `type_conformance`              | rows in the cast-failure side table        |
| `physical_range`                | `WHERE c * f + o < minSI`                  |
| `ts_gap`                        | `lead(t) - t > k * median(step)`           |
| `ts_order`                      | `t < lag(t)`                               |
| `flatline`                      | run-length via `lag` and window sums       |
| `spike`                         | rolling median and MAD windows             |
| `clock_change`                  | `ORDER BY id, row`; steps vs zone changes  |

The four coverage primitives (`site_sampling`, `site_follow_up`, `site_threshold` and `site_screening`, decision D-39) look at a reconciliation's sites, not a dataset's rows, so they have no SQL template: both engines work them out over the reconciliation's result.

This keeps the semantics engine-neutral, and the conformance suite proves both engines agree.

### 8.4 Memory budget

- Default 1.5 GB in a browser tab, configurable.
- `TableBuilder.estimatedBytes()` is checked after each batch. When the budget would be exceeded, import stops cleanly. The dataset is kept as a partial dataset (`schema.partial = true`), `TW-IMP-006` is raised with the reason and the fix ("open the file in the desktop edition"), and work continues.

### 8.5 Performance targets to measure (Chromium headless, 4 CPU)

These are targets, recorded in `docs/benchmarks.md`, not claims:

- first preview < 5 s for any file size (sniff reads at most 1 MiB);
- 1 M rows × 10 columns CSV imported in < 20 s;
- a grid page fetch < 50 ms;
- the generic checks on 1 M rows < 10 s;
- UI response < 100 ms, because the engine runs off the main thread.

---

## 9. Audit and traceability design

### 9.1 Audit entry

```ts
interface AuditEntry {
  seq: number;
  at: string /* ISO-8601 UTC, ms */;
  actor:
    | { kind: "user"; profileId: string; name: string; role: "Analyst" | "Reviewer" | "Viewer" }
    | { kind: "system"; component: "detector" | "engine" };
  action: AuditAction;
  target: AuditTarget;
  old?: JsonValue;
  new?: JsonValue;
  reason?: string;
  method?: ConversionMethod;
  rule?: { id: string; version: string };
  payload?: JsonValue;
  prev: string;
  hash: string;
}
```

- `hash = SHA-256(utf8(canonicalJson(entry without hash)))`.
- The genesis `prev` is `SHA-256('tracewell-audit-v1:' + projectId)`.
- Timestamps come from the injected `Clock`.
- An entry is held as its canonical text reads back and laid out as the interface above lists its members, with those of its actor, target, method and rule in the order of their own types; `old`, `new` and `payload` keep the sorted keys of the canonical text. Every engine holds it so, which is why a value from the log reads the same wherever it is written out.

### 9.2 Rules

- A reason is mandatory, and checked by the engine (at least 3 non-space characters), for edits, accepts, exclusions, overrides, steps, step removal, project-area and convention changes, rule-pack installs, assignments, sign-offs (the reason is the reviewer's statement) and reverts. Comments carry text instead.
- The engine API has no update or delete method for the log (FR-AUD-02). Undo is a compensating `entry.revert` entry. Redo makes the undone change again as a new entry (decision D-28).
- Bulk operations write **one** entry. For example, a unit conversion records factor, offset, formula, citation and the count of values converted and nulls skipped, not millions of cell entries.
- The chain is **tamper-evident, not tamper-proof**. Someone who rewrites the whole chain can recompute it; a signed chain would need a key for every user. Rule-packs are signed (decision D-17), but that proves who published a pack, not who wrote a log. README files state this honestly.

### 9.3 Cell lineage (`explainCell`)

`explainCell` returns:

1. the original file (name, SHA-256) and locator (`line 1042, field 3` / `Sheet1!C17` / `feature 12, property "rate"`);
2. the raw text;
3. the parse (type, method, null marker);
4. every audit entry that touched the cell or its column, in order, with old/new, reason, method and actor;
5. the current value.

The Properties panel shows this for the selected cell.

**Native engine (slice 2).** The native engine answers `explainCell` the same way. The raw text of a failed parse or a null marker comes from the exceptions table; a value that parsed is stored typed only, so its text is read again from the original file (or from the project file's stored original) under the import's plan, stopping at the record. On a large file that read is as long as reading up to the row, as it is in the TypeScript engine.

### 9.4 Canonical encoding and digests (normative)

The same encoding is used by every engine and by the Python oracles.

**Canonical number.** Exactly ECMAScript `Number.prototype.toString` for finite numbers, with `-0` written as `0`. The Python oracle implements the same algorithm from `repr()` digits. Where a number is as near to two shortest decimal numbers, the one with the even last digit is written, unless it reads back as another number: 2⁻²⁵ is `2.9802322387695312e-8`.

**What earlier builds saved.** Native builds before protocol 0.50 wrote the greater of the two, `2.9802322387695313e-8`. No engine writes it any more. A dataset digest or an entry's hash that does not match is compared once more with the numbers written that way, before a difference is reported (decision D-52). Both texts are of the same number, so a changed value is still told. A project saved again keeps those entries with the hashes they had, and writes their numbers as now, so a verifier outside Tracewell has to try both texts too.

**Canonical cell** (`C`):

| Value    | Encoding                                                                       |
| -------- | ------------------------------------------------------------------------------ |
| null     | `∅` (the two bytes 0xC3 0x98 are not used; the literal is `\u0000N`)           |
| string   | `s:` + exact text (no Unicode normalisation)                                   |
| number   | `n:` + canonical number                                                        |
| boolean  | `b:1` / `b:0`                                                                  |
| date     | `d:YYYY-MM-DD`                                                                 |
| datetime | `t:` + ISO UTC with milliseconds (Excel serials are rounded to the ms on read) |
| geometry | `g:` + canonical JSON of the geometry                                          |

**Canonical JSON.** Object keys sorted by UTF-16 code unit, no whitespace, numbers as canonical numbers, strings escaped as `JSON.stringify` does.

**Column digest.** SHA-256 over the concatenation, in view row order, of `len(utf8(C))` in ASCII decimal + `:` + `utf8(C)`.

**View digest.** SHA-256 of `canonicalJson({ rowCount, columns: [{ name, unit, type, sha256 }] })`.

Digests drive export read-back, `.twp` replay verification, the conformance suite and the oracles.

---

## 10. Export validation design

### 10.1 Profiles (destination, not format)

| Profile   | Label in UI                          | Output                                                                                                                                                                                                                                                                 |
| --------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `excel`   | Microsoft Excel                      | `.xlsx` with **Data**, **Report** and **Log** sheets (details below)                                                                                                                                                                                                   |
| `production-report` | Daily or monthly report (Excel) | `daily-report-<day>.xlsx` or `monthly-report-<month>.xlsx` (decision D-52): what each series of the dataset, such as each well, came to on a day with its month to date, or over a month, details below. It is made with Reports › Daily or monthly report. Read back by `RB-OPEN`, `RB-XLSX-STRUCTURE`, `RB-XLSX-TYPES`, `RB-XLSX-VALUES` and `RB-REPORT-TOTALS` |
| `emissions-statement` | Emissions statement of each LNG cargo (PDF) | A PDF for each cargo (decision D-57), named after it: `Emissions statement <cargo>.pdf`. What was emitted until the cargo was delivered, details below. It is made with Reports › Emissions statements of LNG cargoes. Read back by `RB-OPEN`, `RB-PDF-STRUCTURE`, `RB-PDF-TEXT` and `RB-PDF-CONTENT` |
| `csv`     | Databases, Python, R (CSV)           | UTF-8 without BOM, RFC 4180, comma, CRLF, ISO dates, `.` decimal, canonical numbers, header `Name [unit]`. Optional formula neutralisation (below)                                                                                                                     |
| `bi`      | Power BI / Tableau                   | `data.csv` for Power BI Desktop, Tableau Desktop and Excel's Power Query (decision D-41): UTF-8 with BOM, headers `Name (unit)`, decimal numbers always with a point and never an exponent, date-times in UTC without an offset; with the field list `fields.csv` and the Power Query script `data.pq`, details below. Read-back adds `RB-BI-FIELDS` and `RB-BI-SCRIPT` |
| `parquet` | Python, Spark, DuckDB, data lakes    | Apache Parquet (slice 2): one typed column per field, names `Name [unit]`; DOUBLE, INT64, BOOLEAN, DATE, UTC TIMESTAMP (microseconds; values are whole milliseconds), UTF8; Snappy compression, which every Parquet reader supports. Read-back adds `RB-PARQUET-TYPES` |
| `geojson` | QGIS / ArcGIS / web maps (GeoJSON)   | RFC 7946 FeatureCollection, lon/lat order, full-precision coordinates, no `crs` member. Built from the geometry column or from latitude/longitude roles. Refused (`TW-EXP-003`, with a fix) if the CRS is not WGS84; the fix is to transform the coordinates first.        |
| `shapefile` | QGIS / ArcGIS (Shapefile)          | ESRI Shapefile (slice 3, FR-EXP-04) in the CRS of the data, details below. Read-back adds `RB-SHP-STRUCTURE` and `RB-SHP-GEOMETRY` |
| `kml`     | Google Earth (KML)                   | KML 2.2 (OGC 07-147r2, slice 3) in WGS 84, details below. Read-back adds `RB-KML-STRUCTURE` and `RB-KML-GEOMETRY` |
| `flatgeobuf` | QGIS / ArcGIS / GDAL (FlatGeobuf) | FlatGeobuf 3 (slice 3) in the CRS of the data, details below; also what a Shapefile past 2 GB is delivered as (FR-EXP-03). Read-back adds `RB-FGB-STRUCTURE` and `RB-FGB-GEOMETRY` |
| `geopackage` | QGIS / ArcGIS / GDAL (GeoPackage) | OGC GeoPackage 1.2 (slice 3, decision D-16) in the CRS of the data, details below. Read-back adds `RB-GPKG-STRUCTURE` and `RB-GPKG-GEOMETRY` |
| `pdf`     | Report for reading and sign-off (PDF) | A PDF 1.7 report on A4 pages (slice 5, decision D-25) that describes the data and does not hold it, details below. Read-back adds `RB-PDF-STRUCTURE`, `RB-PDF-TEXT` and `RB-PDF-CONTENT` |

Excel profile details:

- **Data sheet:** a single header row `Name [unit]`; numbers stored as numbers; real dates (serial + date format); no merges; frozen header at A2; autofilter over the data range.
- **Report sheet:** project, sources with SHA-256, rule-packs, unit registry, conversions, steps, exclusions, assumptions, open issues by severity, and the expected column digests.
- **Log sheet:** the audit log.
- **Substitutions:**
  - more than 1,048,575 data rows → the data is delivered as CSV inside the package, and the workbook keeps Report and Log plus a substitution notice (`TW-EXP-002`, FR-EXP-03);
  - a cell text longer than 32,767 characters (for example a long geometry) → that column is moved to a CSV side file with a notice.
- Workbook creation time is set from the injected clock, never the wall clock, so output is deterministic.

Daily and monthly report details (decision D-52):

- **Sheets of a daily report:** Summary, a row for each value over all the series: the day, the day before, the change, the month to date, and how many series reported it. Day, a row for each series: each value, its change and its month to date, the days and values missing, and what to know of the day. Month to date, a row for each day over all the series. Then Notes, Report and Log.
- **Sheets of a monthly report:** Summary, with each value's total, mean per day and last day. Month, a row for each series, with the days missing, in part and changed by hand. Days, a row for each day over all the series. Daily values, a row for each series and day. Then Notes, Report and Log.
- **Rates:** a rate that is totalled has a row, or a column, of its own for the amount it makes, in the amount's unit.
- **Layout:** one header row `Name [unit]`, frozen with the date and the series beside it, and a filter over the rows of every sheet but Report. No merged cells and no formulas, one kind of value in a column. Cells hold the full values and show a fixed number of decimals. Landscape pages, one page wide, repeat the header.
- **Report and Log sheets:** the report's day or month, series and values, how each adds up, and the rows read and left out; then what the Excel profile's Report sheet says of the sources, rules, steps and issues; and the audit log.
- **Package:** named after the dataset and its day or month, such as `Alpha Field daily report 2026-12-05`. The manifest's `report` records the settings, the days covered and the counts, and the README explains the sheets.
- **Limits, with a fix:** 10,000 series and 30 values. The Notes sheet lists the first 100,000 notes, and the Report sheet says how many there are. A date before 1900 has no form in Excel, so its workbook is refused.
- **Read-back:** every cell against the value written, its kind and its number format. RB-REPORT-TOTALS then adds up the cells read from the file, over the series and over the days, and compares each sum with the total the file states. The browser tests add an independent Python reader, which works the figures out from the field's own file, and the parity suite requires both engines to write the same bytes.

Emissions statement details (decision D-57):

- **Files:** one PDF for each cargo chosen, written as the PDF report is (decision D-25), and titled `Emissions statement: LNG cargo <cargo>`. Where a cargo is named by several rows, each file also names its row.
- **Content:** who states the emissions; the cargo, with the energy and the LNG delivered; the total, for each MMBtu, the methane and the share on secondary data; a table by stage of the chain, which lists the stages without a figure as not included; a table of every source with its amount and its gases; where each figure was read, whether its data are primary, and its source; the emission factors and warming potentials with their sources; what is not included; the values behind it that were changed by hand, with the reason; the steps; the source files; and the record with its checksums. It holds nothing of the other cargoes.
- **Package:** named `Emissions statement <cargo>`, or `<dataset> emissions statements` for several. The manifest's `statement` records the settings, the release and checksum of the emission factors, and the figures of every cargo in full. The README lists each file with its total. The package is the record of the party that states the emissions. Its log and its issues are of the whole dataset, so the PDF is what goes to a buyer.
- **Limits, with a fix:** 500 cargoes at once. A cargo that lacks a value is refused.
- **Read-back:** every document as the PDF report is. RB-PDF-CONTENT finds the checksums of the source files, the emission factors, the units, the rule packs and the data. The browser tests add an independent Python check, which works the figures out from the register's own file, and the parity suite requires both engines to write the same bytes.

Power BI and Tableau profile details (decision D-41):

- **Files:** `data.csv`, `fields.csv` and `data.pq`, each UTF-8 with a byte-order mark.
- **Data:** RFC 4180, commas and CRLF. Headers `Name (unit)`, and `Name (UTC)` for a date-time without a unit. Decimal numbers with a point and never an exponent, whole numbers in digits, date-times in UTC as `YYYY-MM-DD HH:MM:SS` with `.mmm` when the milliseconds are not zero; other values as in the CSV profile. Formulas are never neutralised.
- **Field list:** a row per column with its header, name, unit, type, its types in Power BI and in Tableau, and its geographic role (Latitude or Longitude).
- **Script:** loads `data.csv` from a folder the user sets, as UTF-8 CSV with its number of columns, and types every column in the culture `en-US`; nothing is detected.
- **Refusal, with a fix:** two headers that are the same but for case (rename one, or export as CSV).
- **Read-back:** the data as a CSV file is read back, with the byte-order mark and the profile's forms; RB-BI-FIELDS reads the field list against the columns; RB-BI-SCRIPT reads the script with an M tokenizer apart from the writer and matches every step, name and type. The browser tests add an independent Python reader, and both engines write the same bytes.

Google Earth profile details:

- **File:** `data.kml`, one `Document` named after the dataset, holding one `Placemark` per row: its `name` from the first ID column, every other column as `ExtendedData`/`Data` named by its header `Name [unit]` (an empty `value` for no value), and its geometry, or the point of the latitude and longitude columns. Positions are `longitude,latitude[,height]` in canonical numbers, so they read back exactly; a multi-part geometry or a collection is a `MultiGeometry`, which a reader takes back as a multi-part geometry when its members are all of one kind. Rings are written as they are. Text is escaped so every XML parser returns it unchanged: `&`, `<` and `>`, a carriage return as `&#13;`, and in attribute values quotes, tabs and line feeds as references.
- **Refusals, with a fix:** no geometry column and no latitude and longitude; a CRS other than WGS 84 (transform the coordinates first, or export as a Shapefile, which keeps the data's CRS).
- **Substitutions (`TW-EXP-002`):** a column with characters XML 1.0 cannot carry (most control characters) moves to `data-long-text.csv`; a geometry without a valid shape leaves its placemark without a geometry; a position with more than three numbers keeps its first three.
- **Read-back:** a reader apart from the writer (saxes in the TypeScript engine, the engine's own XML reader in the native one, never a DTD) checks the root and namespace, the one Document and its name, one placemark per row with the columns in order and at most one geometry; the values by column digest; and every geometry against its row's in the form a reader takes back. The browser tests add an independent Python reader (ElementTree), and both engines write the same bytes.

Shapefile profile details (FR-EXP-04):

- **Files:** `data.shp`, `data.shx` and `data.dbf` (ESRI Shapefile Technical Description, July 1998; dBASE III), `data.prj` with the ESRI WKT of the data's CRS, built from the CRS registry (decision D-15) and checked against the WKT ESRI publishes for each system, `data.cpg` (`UTF-8`) and `data.fields.csv`, which maps each field name to the column's full name, unit and type.
- **Shapes:** from the geometry column, or points from the coordinate pair the CRS has (longitude and latitude, or easting and northing), written in the CRS of the data with no transformation. One file holds one kind: points (Point, or MultiPoint when any row is one), lines (polyline: LineString and MultiLineString) or polygons (Polygon and MultiPolygon, outer rings clockwise and holes anticlockwise, as the format requires), with the Z variant when every position has a height. A row without a geometry has a null shape; a geometry without a valid shape is written as a null shape and listed as a substitution.
- **Fields:** text as `C` (as wide as the longest value, UTF-8), whole numbers as `N(18,0)`, numbers as `N(24,15)` holding the canonical number text, booleans as `L`, dates as `D`, date-times as ISO text. Names have at most 10 characters (letters, digits and `_`, starting with a letter), unique whatever their case, a clash taking `_1`, `_2`. A value a field cannot hold exactly, because readers trim spaces at both ends and a `C` field holds 254 bytes, moves its column to `data-long-text.csv`, row for row (`TW-EXP-002`).
- **Refusals, with a fix:** no geometry and no coordinate pair; a CRS that is not known or that the registry cannot describe; more than one kind of geometry, or geometries with and without heights (export as FlatGeobuf or GeoJSON).
- **Over 2 GB (FR-EXP-03):** when the `.shp` or the `.dbf` would be larger than the 2 GB the format addresses, the plan computes their sizes exactly and the package holds `data.fgb` instead, written by the FlatGeobuf profile's rules, with a `TW-EXP-002` substitution that states the size and what replaces it. The test suites reach this path by lowering the limit, in both engines.
- **Read-back:** a reader apart from the writer checks the file codes, lengths, the index against the records, record numbers, shape types, every record's box and the header's box and height range, the .dbf record count, field names and types against the field list, the `.prj` and `.cpg`; the field list against the headers; the .dbf values by column digest; and every shape against its row's geometry in the form a reader makes of it (rings grouped by orientation). The browser tests add an independent Python reader of the package, and the parity suite requires both engines to write the same bytes.

FlatGeobuf profile details:

- **File:** `data.fgb`, FlatGeobuf 3 (flatgeobuf.org): the magic bytes, a header and one feature per row, in row order, each a size-prefixed FlatBuffer. There is no spatial index, since one would reorder the features (its node size is written as 0). Both engines build the FlatBuffers with the same small builder of their own (back to front, every value aligned to its size, a vtable before each table, none shared), so they write the same bytes; a unit test in each engine checks a header and a feature against bytes worked out by hand from the FlatBuffers rules.
- **Header:** the dataset name, the envelope (min x, min y, max x, max y of every position), the geometry type when every geometry has the same one and Unknown for a mix, `has_z` when every position has a height, the feature count, and the CRS as organisation `EPSG`, its code and its name (`OGC:CRS84` is recorded as EPSG 4326, whose x and y FlatGeobuf also takes as longitude and latitude).
- **Geometries:** from the geometry column, or points from the coordinate pair the CRS has, in the CRS of the data with no transformation. Any mix of kinds is kept, collections included: a multipolygon or a collection is a geometry of parts, a polygon or multi-line has the running ends of its parts unless it has exactly one, so empty geometries read back as they were.
- **Columns:** every other column as a property named by its header `Name [unit]`: text as String, whole numbers as Long, numbers as Double, booleans as Bool, dates and date-times as DateTime ISO text, other geometries as Json. Text of any length is kept.
- **Refusals, with a fix:** no geometry and no coordinate pair; a CRS that is not known, or that has no EPSG code; geometries with and without heights (export as GeoJSON).
- **Substitutions (`TW-EXP-002`):** a geometry without a valid shape leaves its feature without a geometry; a position with more than three numbers keeps its first three.
- **Read-back:** a reader apart from the writer checks the magic bytes and version, the name, the feature count, that there is no index, the geometry type, `has_z` and no measures, the CRS, the column types, every feature's type against the header's, and the envelope against the geometries read; the headers, the values by column digest, and every geometry against its row's, coordinate for coordinate. The native read-back reads one feature at a time. The browser tests add an independent Python reader (struct), and the parity suite requires both engines to write the same bytes. The file has not yet been opened in GDAL or QGIS in the test suites (section 16).

GeoPackage profile details:

- **File:** `data.gpkg`, an OGC GeoPackage 1.2 (application ID `GPKG`, user version 10200) on the SQLite file format writer of decision D-16: `gpkg_spatial_ref_sys`, `gpkg_contents` and `gpkg_geometry_columns` as the standard defines them, with their automatic indexes, the feature table `data`, and `sqlite_sequence`, since the feature ID is `INTEGER PRIMARY KEY AUTOINCREMENT` as GDAL makes it. No R-tree spatial index: QGIS and GDAL create one when asked.
- **Layer:** one row of `gpkg_contents`: the table `data` of features, its identifier the dataset name (which QGIS and ArcGIS show), its extent the box of every position, and its last change the time of the export.
- **CRS:** the system of the data by organisation `EPSG`, its code and its OGC WKT 1, written from the CRS registry with an AUTHORITY for every object; `OGC:CRS84` is EPSG 4326, whose x and y a GeoPackage takes as longitude and latitude. The rows for the undefined Cartesian (−1) and geographic (0) systems and for WGS 84 are always there. A system outside the registry is refused (export as FlatGeobuf, which records the EPSG code alone).
- **Features:** one per row, in row order, with feature IDs 1, 2, 3…; the geometry in the column `geom` as GeoPackageBinary (little-endian, a point without an envelope, an empty geometry with the empty flag, every other geometry with its x and y envelope) holding ISO WKB. Any mix of kinds is kept, and heights are per geometry: a geometry has them when every position has one, and `gpkg_geometry_columns.z` says whether none, all or some geometries have them. The geometry type is the one kind when every geometry has it, else `GEOMETRY`.
- **Fields:** every other column, named by its header `Name [unit]`: text as TEXT, whole numbers as INTEGER, numbers as REAL, booleans as BOOLEAN (0 and 1), dates as DATE and date-times as DATETIME text in the form the standard gives, other geometries as GeoJSON TEXT. Names of any length; the feature ID and geometry fields take the names `fid` and `geom`, or `fid_1` and `geom_1` when a column has those names (a substitution says so).
- **Refusals, with a fix:** no geometry and no coordinate pair; a CRS not known, or outside the registry; two column names that SQLite would take as one (they differ only in the case of ASCII letters), or a name with a NUL character.
- **Substitutions (`TW-EXP-002`):** a geometry without a valid shape leaves its feature without a geometry; a position with more than three numbers keeps its first three; a geometry with heights at some positions only is written without them.
- **Read-back:** the product's SQLite reader, apart from the writer, checks the application ID and version, the three systems and the data's with its code and WKT, the one layer with its identifier, time and system, the geometry column's row, the declared types of the feature ID, geometry and fields, feature IDs 1, 2, 3… in order, every geometry's SRS ID, type, envelope and empty flag, the layer's extent and `sqlite_sequence`; the field names, the values by column digest, and every geometry against its row's, coordinate for coordinate. The native read-back reads one page at a time. The browser tests add SQLite itself as an independent reader (Python's sqlite3, with its integrity and foreign key checks and a WKB decoder of its own), and the parity suite requires both engines to write the same bytes but for the export time.

PDF report profile details (decision D-25):

- **File:** `report.pdf`, PDF 1.7 with a classic cross-reference table, A4 pages, and the standard fonts Helvetica, Helvetica-Bold and Courier in WinAnsiEncoding, named and not embedded. The document information gives the title "Data report: <dataset>", the owner as author, the export as subject, and the export's time.
- **Content:** the title and subtitle; Summary; Sources (file, size, SHA-256); Rule packs (ID, version, SHA-256); Steps; Assumptions; Columns (header `Name [unit]`, type and the SHA-256 of the values, as the manifest gives them); Issues (severity, rule, title and message, open of flagged, status); Decisions (every audit entry); and a note on verifying the package. Checksums are set in Courier, one to a line.
- **Characters:** a character outside WinAnsiEncoding is spelled out when it is one of Tracewell's own symbols and shown as "?" otherwise, with a note at the top that counts them.
- **Read-back:** a reader apart from the writer checks the cross-reference table, every object and the page tree; the A4 pages, fonts and document information; every line against the layout, in its font, size and place; and that the report names the data digest and every source, rule-pack and column checksum.

### 10.2 Pipeline

```text
plan (substitutions, refusals)
  → write data file(s) with export writers
  → READ BACK each data file with the product readers (formats/*: a separate code path from the writers),
    re-typed with the manifest's column types
  → compare: open ✓, row count ✓, header names/units ✓, per-column canonical digests ✓, format-specific checks ✓
  → assemble package (README.txt, manifest.json, audit.jsonl, issues.csv, CHECKSUMS.sha256, data files)
  → RE-OPEN the package: every SHA-256 in CHECKSUMS.sha256 matches; the data file inside is re-validated
  → only then: ExportResult{ok}, `export.create` audit entry, download offered
```

On any failure, no package is offered. The validation report is shown, and `TW-EXP-001` is raised with the failing checks.

### 10.3 Read-back check IDs

| ID                   | Check                                                                                                                                                          |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RB-OPEN              | The file parses with the product reader                                                                                                                        |
| RB-ROWS              | Row count equals the output view                                                                                                                               |
| RB-HEADER            | Single header row; names, order and units equal                                                                                                                |
| RB-VALUES            | Every column digest equals the view's column digest                                                                                                            |
| RB-CSV-ENCODING      | Valid UTF-8, no BOM (a BOM for the Power BI and Tableau profile, decision D-41), consistent field count                                                       |
| RB-XLSX-TYPES        | Numeric columns stored as numbers (`t="n"`), date columns have date number formats, no number stored as text                                                   |
| RB-XLSX-STRUCTURE    | Sheets Data/Report/Log present, frozen pane A2, autofilter covers the data, no merged cells in Data                                                            |
| RB-XLSX-VALUES       | Every cell of a workbook of typed sheets (the OGMP workbook, decision D-40, and a daily or monthly report, decision D-52) holds the value written, the headers included, and no cell lies outside the rows and columns written |
| RB-REPORT-TOTALS     | The cells of a daily or monthly report's workbook (decision D-52), added up as read from the file over the series and over the days, come to the totals its Summary and Month sheets state |
| RB-JSON-CONTENT      | A JSON file of the verifier package (decision D-40) parses as the JSON written, is written as canonical JSON (section 9.4) and has the SHA-256 the manifest gives |
| RB-BI-FIELDS         | The field list of the Power BI and Tableau profile (decision D-41): a byte-order mark, its header, and one row per column of `data.csv`, in order, with its header, name, unit, type, its types in Power BI and Tableau and its geographic role |
| RB-BI-SCRIPT         | The profile's Power Query script, read with an M tokenizer apart from the writer: a byte-order mark; `data.csv` read as UTF-8 CSV with commas and its number of columns; every column's name and type, in order, as `data.csv` and the manifest give them; the culture `en-US` |
| RB-SHP-STRUCTURE     | File codes and lengths, the .shx pointing at every record, record numbers and shape types, boxes and height ranges that bound the shapes, as many .dbf records as shapes, field names and types as data.fields.csv lists them, the `.prj` of the data's CRS, a UTF-8 `.cpg` |
| RB-SHP-GEOMETRY      | Every shape equals its row's geometry in the form a reader makes of it, coordinate for coordinate |
| RB-KML-STRUCTURE     | A KML 2.2 root, one Document named after the dataset, one placemark per row holding the columns in order and at most one geometry |
| RB-KML-GEOMETRY      | Every placemark's geometry equals its row's in the form a reader takes back from KML, coordinate for coordinate |
| RB-FGB-STRUCTURE     | FlatGeobuf 3 magic bytes, the header named after the dataset, its feature count equal to the features, no spatial index, the expected geometry type, heights and no measures, the EPSG code of the data, column types by logical type, every feature of the header's type, an envelope that bounds the geometries |
| RB-FGB-GEOMETRY      | Every feature's geometry equals its row's, positions of at most three numbers, coordinate for coordinate |
| RB-GPKG-STRUCTURE    | GeoPackage application ID and version 1.2, the undefined systems, WGS 84 and the data's system by EPSG code and WKT, one feature layer named after the dataset with the export time and an extent that bounds the geometries, its geometry column row, declared field types, feature IDs 1, 2, 3… in row order, each geometry's SRS ID, type, envelope and empty flag, and `sqlite_sequence` |
| RB-GPKG-GEOMETRY     | Every feature's geometry equals its row's, heights where every position of the geometry has one, coordinate for coordinate |
| RB-GEOJSON-STRUCTURE | FeatureCollection, feature count, no `crs` member, positions within WGS84 bounds, rings closed with ≥ 4 positions, coordinate order consistent with the source |
| RB-PARQUET-TYPES     | Every column has the physical and converted (or logical) type of its logical type; other writers' equivalent annotations are accepted (DuckDB's `INT_64`)      |
| RB-PDF-STRUCTURE     | As many A4 pages as were laid out, the three standard fonts in WinAnsiEncoding on every page, and the document's title, author, subject, creator and time |
| RB-PDF-TEXT          | Every line of every page reads back as laid out: the same text in the same font and size at the same place |
| RB-PDF-CONTENT       | The report names the data digest and the SHA-256 of every source, rule-pack and column, each on a line of its own; an emissions statement those of the sources, the emission factors, the units, the rule packs and the data |
| RB-PKG-CHECKSUMS     | Every package entry matches `CHECKSUMS.sha256` (compatible with `sha256sum -c`)                                                                                |
| RB-PKG-CONTENTS      | Manifest validates against its schema; the README lists every source and its checksum, the rule-packs and the open warnings                                    |

`buildExport` accepts injectable writers so fault-injection tests can corrupt one value, truncate a row or drop a sheet. Each of these must fail validation.

### 10.4 Package contents (FR-EXP-07)

`<baseName>-<exportId>.zip`:

- the data file(s);
- `README.txt`: what this is, sources with SHA-256, rule-pack versions, unit registry version, the conventions and the latest sign-off when there are any, steps in plain language, assumptions, open warnings, substitutions, validation result, how to verify;
- `manifest.json`;
- `audit.jsonl`;
- `issues.csv`;
- `CHECKSUMS.sha256`.

ZIP entries are sorted and use a fixed timestamp (1980-01-01). DEFLATE is pure JavaScript (fflate), so bytes are identical in Node and the browser.

**Native engine (slice 2).** The native engine follows the same pipeline for every profile. The CSV and GeoJSON writers are ported, so both engines write the same `data.csv` and `data.geojson` byte for byte; Parquet is written by DuckDB `COPY`, a geometry as JSON text with the JSON annotation. The workbook writer is ported too: the Data sheet's rows are streamed to a file as they are read from the view, so a sheet of a million rows is never held in memory, and the Report and Log sheets, the frozen header, the filter and the date formats are the TypeScript writer's. The Excel plan is the same: more data rows than a sheet holds go to `data.csv`, and text longer than a cell holds to `data-long-text.csv`, each listed as a TW-EXP-002 substitution, which the profile list shows before the export. Read-back uses separate readers (the ported CSV reader in strict mode; DuckDB's Parquet reader; the ported workbook reader, which checks storage types, the frozen header and the filter as well as the values; the ported GeoJSON reader, a feature at a time), and the package is re-opened, its checksums verified and every data file inside extracted and read back again. The JSON text in the Log sheet is the same too, because both engines hold an entry's members in one order (section 9.1). Entries are STORED, with ZIP64 fields when an entry or offset reaches 4 GiB, so a package of any size opens in standard tools. A request may name a file (`target: {kind: 'path'}`); a package larger than 256 MiB that names none stays in the work folder, and `ExportResult.path` says where.

**Formula neutralisation (slice 2, `ExportRequest.neutralizeFormulas`).** For CSV data files, text that a spreadsheet program would run as a formula (starting with `= + - @`, a tab or a carriage return) gets one more leading apostrophe, which spreadsheets show as text (OWASP CSV injection guidance). Text that already starts with apostrophes before such a character gets one more too, so read-back removes exactly one and the column digests still match. The manifest records `options.neutralizeFormulas`, and the README says how to restore the values. The Power BI and Tableau profile never neutralises them, since neither tool runs formulas (decision D-41).

**Methane outputs (R1, FR-MET-12, decision D-40).** The outputs of a project's methane reconciliation are not profiles of a dataset but follow the same pipeline: `exportMethane` reconciles the project again, writes the output, reads it back, packages it with `README.txt`, `manifest.json` (`MethaneExportManifest`), `audit.jsonl` and `CHECKSUMS.sha256`, and opens the package again before it is offered. The reconciliation report is `reconciliation.pdf`, written and read back as the PDF profile's report is, except that RB-PDF-CONTENT asks for the SHA-256 of the reconciliation, the technologies, the built-in technology library, the rule-packs and the source files, and RB-PKG-CONTENTS for the reconciliation's SHA-256, every source file's, the rule-packs and the open warnings in the README. The OGMP workbook is `ogmp-reconciliation.xlsx`, written by the Excel profile's workbook writer and read back by RB-OPEN, RB-XLSX-STRUCTURE and RB-XLSX-TYPES over its nine sheets and by RB-XLSX-VALUES, which compares every cell with the value written. The verifier package holds the report and the workbook, `reconciliation.json` and `technologies.json` read back by RB-JSON-CONTENT, a rows file of each dataset the reconciliation read with what it made of every row, read back as a CSV export is, and the source files, which RB-PKG-CONTENTS checks against the SHA-256 their folders name. There is no `issues.csv`: the open warnings are the coverage findings, the datasets not used and the sites that call for an investigation and have none.

---

## 11. Project file format (`.twp`, format 0.1)

A ZIP container with sorted entries, a fixed entry timestamp and originals STORED (uncompressed):

```text
mimetype                         "application/vnd.tracewell.project+zip"  (first entry, stored)
manifest.json                    format "tracewell-project", formatVersion "0.1", appVersion, projectId, name,
                                 createdAt, savedAt, savedBy, unitSystem, projectArea,
                                 unitRegistry {version, sha256}, rulePacks [{id, version, sha256}],
                                 originals [{fileId, name, size, mediaType, path}],
                                 datasets [{id, name, rowCount, workingDigest, outputDigest}],
                                 auditHead {seq, hash}, entries [{path, size, sha256}]
originals/<sha256>/<file name>   byte-identical originals
audit.jsonl                      the event log (single source of truth), one canonical-JSON entry per line
rulepacks/<id>-<version>.json    exact rule-pack text used
units/registry-<version>.json    exact unit registry text used
README.txt                       how to inspect and verify (sha256sum -c CHECKSUMS.sha256)
CHECKSUMS.sha256                 every entry except itself
```

Working data is **not** stored in slice 1; it is rebuilt by replay. Format 0.2 (decision D-13) adds per-dataset caches under `data/<datasetId>/` (`rows.parquet`, `exceptions.parquet`, `notes.json`, and `issues.json` once the dataset is checked). The manifest's `caches` lists them with the `source.add` entry each holds the result of, and, for issues, the entry they follow (`afterSeq`), so large projects open without importing or checking again. Every reader verifies their checksums; one that uses them still verifies the audit chain and the dataset digests after replay.

**On open, in order.** Each failure is recorded as an `IntegrityCheck` and an issue:

1. ZIP readable, mimetype and format version supported (TW-PRJ-004).
2. Manifest validates.
3. Every entry's SHA-256 matches the manifest (TW-PRJ-004).
4. Every original's SHA-256 matches its content address (TW-PRJ-001).
5. Audit chain verifies (TW-PRJ-002).
6. Replay of the log succeeds and the dataset digests equal the manifest (TW-PRJ-003).

Any failure opens the project **read-only**, with the reasons shown in an Open report. It is never blocked from opening and never silently repaired. Each save appends a `project.save` entry recording the state digest.

**Native engine (slice 2, decision D-13).** The native engine writes format 0.2: the same entries, canonical manifest, checksums and README as the TypeScript writer, all STORED, with ZIP64 fields past 4 GiB, plus the caches. Dataset digests are computed as `viewDigest` computes them, and every original is checked against its file ID before the save is recorded, so a changed file leaves no save behind. Opening makes the same checks in the same order, with the same findings, and replays the log. The open report reads check for check as the TypeScript engine's on the same file, except that a passed replay says how the datasets were rebuilt. Each failed rule becomes one issue of the system rule pack (TW-PRJ-001 to TW-PRJ-004), listed with the dataset issues. As in the TypeScript replay, an original that is missing, cannot be read or is not the file imported stops the replay at its import, even when a cache could stand in for it. A dataset is restored from its caches when all three are present, verified and tied to its `source.add` entry, and imported again from its original otherwise. Its issues are restored from its issues cache when that is present, verified, follows an entry of the log and reads back whole: entries up to that one change nothing in the dataset's issues during the replay, and the cached issues are installed there. Any later check run or re-check runs again with the same rule packs. The digests are then compared with the manifest's. A read-only project refuses imports, checks, exports and saves. Originals stored in the opened file are copied from it on the next save rather than unpacked. The native engine opens projects saved by the TypeScript engine (inflating their deflated entries under a size guard), and replays the actions it supports: creation, imports of delimited text, assumptions, check runs, cell edits, steps and their removal, recipe runs, acceptances, exclusions, comments, project-area and convention changes, rule-pack installs, assignments, sign-offs, detection overrides, reverts of those, exports and saves. An override replays by reading the original again where it changes values. A dataset that an override read again keeps no data caches in the file, because its working files are no longer what its `source.add` entry imported; it is imported again from its original on open, and its issues cache still applies. A log with any other action stops the replay, with the action named in the Open report. The conformance suite opens each engine's files in the other.

### 11.1 Recipe file (`.twr`, format 1; FR-RCP-01..03, slice 2, protocol 0.5)

A recipe carries the steps from Check to Export to the next period's file. It is one UTF-8 JSON document, checked against a strict schema when read, because recipes are shared between people (FR-RCP-03):

| Member                                   | Content                                                                                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `format`, `formatVersion`                | `tracewell-recipe`, 1                                                                                                                                                    |
| `id`, `name`, `version`                  | `rcp_` + 12 hex of SHA-256(name), so the ID cannot be edited apart from the name; version 1, then one more each time it is saved again from a dataset it was run on       |
| `savedAt`, `savedBy`, `appVersion`       | When, by whom and with which version it was saved                                                                                                                       |
| `columns`                                | The columns the steps use, as imported (before any step converts or hides them): key (the column ID where it was saved), name, type and unit                           |
| `check`                                  | The rule packs (ID, version, SHA-256) it checks with, or null                                                                                                            |
| `steps`                                  | The processing and extraction steps in order, their column IDs being keys of `columns` (with a unit suffix for converted columns, `c4~kPa`)                             |
| `export`                                 | The export profile and its options, or null                                                                                                                              |
| `baseline`                               | The issues of the run it was saved from: rule ID, column names, severity and count per issue, and the row count. Never a value, a message or a row                       |

- **Planning.** On another dataset each recipe column is found by name among the imported columns and must have the same type and unit, because a threshold or a conversion written for psia means something else in bar. Each step is then validated against the dataset as the earlier steps leave it, and the rule packs must be the ones this engine has. The plan lists the mapping, the steps as they will be applied and every problem; a recipe that does not fit is refused before anything is recorded.
- **Running.** A `recipe.apply` entry records the recipe and the mapping with the user's reason; each step is an ordinary `step.apply` entry ("Recipe "Monthly well report" v1: reason") and the checks an ordinary `check.run`. The project therefore replays without the recipe file.
- **Only new or changed issues (FR-RCP-02).** After a run, each issue of the dataset is compared with the baseline by rule ID and column names: new, changed (another count, with the previous count shown) or unchanged. The dataset's issues register shows only new and changed issues by default, with every issue a choice away, and the run reports baseline issues no longer found.
- **Native engine.** The native engine saves, plans and runs recipes with the same rules (`recipes.rs`, ported from `recipes.ts`), records the same entries, and lists issues with the same comparison. A saved recipe's bytes come back with the call as a byte frame. Its JSON has the same members, though not in the same order, which a reader does not depend on. A file that is not a valid recipe is refused as `FORMAT_UNSUPPORTED`; where the TypeScript reader quotes its schema's message for the first wrong member, the native reader names the member in its own words.

### 11.2 Recovery journal (FR-PRJ-03, slice 2, protocol 0.6)

Nothing is lost when the page or the app closes unexpectedly. The engine's state is a replay of the audit log over the original files, so those two are all a recovery needs. After every change the engine writes its session's journal: the audit log as it stands and each original file it has not written yet. In the browser the journal is a folder per session in the origin-private file system; `journal.json`, which names the project and its originals, is written last, so a journal is only read once it names everything it needs.

- **One journal per session.** Each engine session holds a Web Lock named after its session for as long as it runs. A journal is offered for recovery only when its lock is free, so a second tab never takes over the first one's work. Without the Web Locks API nothing is journalled.
- **What counts as unsaved.** The journal's audit entries after its last `project.save`, other than the project's creation. A journal with none is deleted without asking.
- **Recovering.** On start, before a new project is created, the app shows the unsaved work (project, number of changes, time of the last one) with two choices: recover it or discard it. Recovery opens the journal as a project file is opened (each original against its SHA-256, the audit chain, a full replay) and any failure opens it read-only with the matching `TW-PRJ` issue. The recovered project becomes this session's own, journalled again before the old journal is deleted.
- **Native engine (slice 2).** The native engine keeps the same journal on disk, a folder per session under the recovery folder (`--recovery`, by default `tracewell/recovery` in the user's state directory), with the same three parts and `journal.json` written last. A session holds an exclusive lock on its folder's `lock` file for as long as it runs; the operating system releases it however the process ends, so a journal is offered only once its engine has gone. Originals the engine holds the only copy of (uploads into its working folder, or a recovered upload) are copied once; a file the user imported from their own disk is named by its path instead, so a 10 GB original is not written twice, and recovery checks it against its SHA-256 like any original: a changed or missing file opens the recovered project read-only with TW-PRJ-001. The journal is written after every change, before the change's job is reported done. The parity suite crashes engines (`SIGKILL`) and recovers their work in new ones.

---

## 12. Security and offline design

- **No network code.** The production `index.html` carries:

  ```text
  default-src 'self'; script-src 'self'; style-src 'self'; worker-src 'self'; connect-src 'self';
  img-src 'self' data: blob:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'
  ```

  The meta tag is injected at build time only, because the development server needs inline styles. The CSP is the technical guarantee.

- **Map (slice 3).** MapLibre's worker is built as a file of the application's own origin and named to MapLibre (`setWorkerUrl`), so it starts under `worker-src 'self'` without a `blob:` URL. A basemap is read from a PMTiles file the user chooses, through MapLibre's protocol hook, so tiles are read from that file and never fetched; the map has no glyph or sprite URLs, since it draws no text. The CSP is unchanged. An online basemap (FR-MAP-02's optional one) would need `connect-src` for its host behind an explicit setting, and is not built.
- **No remote fonts, analytics or update checks.** The system font stack is used. The status bar always shows **Offline** in slice 1.
- **E2E offline guard.** A shared Playwright fixture routes `**/*` and records any request not to `127.0.0.1:4173`. Every test fails if the list is non-empty.
- **No downloaded engine code.** DuckDB can fetch and load extensions on first use. The native engine links the JSON and Parquet extensions in and turns automatic installing and loading off at start, so it never fetches code nor loads an extension it finds on the machine.
- **Signed rule-packs (decision D-17).** A rule-pack file installs only when a publisher the administrator's policy trusts signed it (Ed25519 over the canonical pack) and the policy does not lock another version. Packs are declarative and hold no code, so an installed pack can change what the checks report but never run anything. Without a policy nothing installs.
- **Host bridge (decision D-14).** The page reaches the native engine through an object its container provides, never over the network. Under the CSP no page script can provide that object; only the container (the test harness, later the desktop shell) can.
- **Untrusted input handling.**
  - The XML parser (saxes) does no DTD or entity expansion, so it is not open to XML external-entity attacks.
  - The ZIP reader has a decompressed-size cap and an entry-count cap (zip-bomb guard).
  - CSV fields and JSON depth are capped.
  - All parsers run in the worker; the UI never evaluates file content.
- **Formula injection.** The XLSX writer never writes formulas. The CSV export has an optional neutralise setting (section 10.4) that prefixes an apostrophe to text a spreadsheet would run as a formula.
- **Supply chain.**
  - Exact version pins and a committed lockfile.
  - Few runtime dependencies (15, each listed in section 14).
  - `scripts/check-licences.mjs` enforces the allow-list on the production dependency tree.
  - Every build ships a software bill of materials and the third-party licence texts, generated from the lockfiles (NFR-08, decision D-24).
- **Privacy.** The application keeps data in memory, in the files the user saves, and in the journal of unsaved work (section 11.2): in the browser's origin-private file system, or in the native engine's recovery folder. Browser storage otherwise holds the UI preferences (theme, density, language, panel layout and saved layouts, decisions D-27 and D-29), the local profiles (names and roles, decision D-18) and the mapping templates, which hold header text and column settings, never values (FR-IMP-06); each access to local storage is wrapped in try/catch.
- **Working folder (native engine).** The native engine keeps its DuckDB database, each dataset's working Parquet file and DuckDB's spill files in a working folder. By default that is a folder of its own in the system's temporary folder, and the engine removes it when its host closes its input: it asks the jobs still under way to stop, waits up to ten seconds for them to let go of the database, and deletes the folder, unless the journals or the mapping templates are kept inside it, as where there is no home folder. A folder the host names (`--workdir`) is the host's to remove. After a crash the folder stays until the system clears its temporary folder. The parity suite closes an engine and checks that its own folder is gone and a named one kept.
- **Security statement (NFR-08).** `docs/tracewell-security.md` sets out for IT reviewers what Tracewell does and does not do with the network, data, files and code, where it keeps what, how to check each statement, and what is not built yet (signed builds and installers).

---

## 13. Testing strategy

### 13.1 Layers

| Layer               | Tool                                                               | What                                                                                                                                                            |
| ------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture        | Vitest                                                             | Import allow-list (§6.2); no deep imports; no UI-to-engine imports                                                                                              |
| Unit                | Vitest (Node)                                                      | Every module, with named fixtures; clock and IDs injected                                                                                                       |
| Property            | fast-check                                                         | CSV writer ↔ papaparse and tokenizer ↔ papaparse (differential); XLSX writer → reader digests equal; unit round trips; RowSet algebra; canonical JSON stability |
| Golden              | Vitest                                                             | Each messy fixture: detections, schema, row count and issue counts by rule ID equal its `.expected.json`                                                        |
| Conformance         | Vitest                                                             | Engine-agnostic workflow scenarios over `EngineApi` (runs on LocalEngine now; on the native engine later, unchanged)                                            |
| E2E                 | Playwright 1.56.1, headless Chromium 1194                          | The real production build, the full workflow per format, offline guard, accessibility smoke; again with the native engine through the host bridge (D-14)       |
| Independent oracles | Python 3.13 (openpyxl 3.1.5, csv, json, sqlite3 with SQLite 3.53), LibreOffice 24.2 headless | Exports re-read by independent implementations; digests or values compared                                                                                      |

### 13.2 Messy-file library (`fixtures/messy/`)

Small committed files, each with `<name>.expected.json`. `SHA256SUMS` guards against accidental changes, and `.gitattributes` marks them binary so line endings are preserved.

| Group              | Fixtures                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CSV/TSV            | `csv_well_daily_golden.csv`, `csv_semicolon_decimalcomma_cp1252.csv`, `csv_utf8_bom_crlf.csv`, `tsv_utf16le_bom.tsv`, `csv_title_rows_units_in_header.csv`, `csv_null_markers.csv`, `csv_quoted_newlines_ragged.csv`, `csv_duplicates_rows_and_keys.csv`, `csv_dates_ambiguous_and_mixed.csv`, `csv_leading_zero_ids_ndl.csv`, `csv_latlon_swapped_out_of_range.csv`, `csv_timeseries_gaps_dups_flatline_spike.csv`, `csv_mixed_units_in_cells.csv`, `csv_pipe_delimited.csv`, `csv_physical_impossible.csv`, `csv_historian_pi_long.csv`, `csv_historian_pi_wide.csv`, `csv_scada_local_clock.csv`, `csv_scada_unix_ms_opc_quality.csv`, `csv_scada_unix_s_status_words.csv`, `csv_run_status_on_change.csv`, `csv_historian_gas_meters.csv`, `csv_accounting_gas_days.csv`, `csv_gas_chromatograph_hours.csv`, `csv_lng_cargo_register.csv`, `csv_lng_shore_register.csv`, `csv_lng_noon_reports.csv`, `csv_lng_emissions_register.csv` |
| XLSX               | `xlsx_merged_two_row_header_units.xlsx`, `xlsx_text_and_serial_dates.xlsx`, `xlsx_two_tables_one_sheet.xlsx`, `xlsx_date1904.xlsx`, `xlsx_hidden_sheets_formulas.xlsx`, `xlsx_numbers_as_text.xlsx`, `xlsx_daily_reports_month.xlsx`. Generated by `make_xlsx_fixtures.py` with openpyxl, then re-saved by LibreOffice headless so formulas carry cached values, which gives two independent producers.                                                                                                                                       |
| GeoJSON            | `geojson_wells_points_wgs84.geojson`, `geojson_legacy_crs_27700.geojson`, `geojson_invalid_geometries.geojson`, `geojson_swapped_lonlat.geojson`, `geojson_mixed_geometry_nested_props.geojson`                                                                                                                                                                                                                                                                                                              |
| GeoPackage         | `gpkg_licence_blocks_bng.gpkg`, `gpkg_wells_points_wgs84.gpkg`. Written by SQLite itself through `make_gpkg_fixtures.py` (Python's sqlite3), so the reader of decision D-16 is tested against the SQLite library's own layout: small pages, overflow, a deleted row, WAL and UTF-16 headers, an R-tree index, a column added after the rows |
| Generated in tests | `big_1m_rows.csv` (seeded, `@slow`), `excel_limit_1_1m_rows.csv` (`@slow`), tampered `.twp` variants, broken audit chains                                                                                                                                                                                                                                                                                                                                                                                    |

Every bug found becomes a new fixture (PRD §16).

### 13.3 E2E specs (`tests/e2e/`)

| Spec                                                                   | Covers                                                                                                                                             |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shell.spec.ts`                                                        | Landmarks, keyboard menu bar, process toolbar states, status bar shows Offline, About shows the owner's name                                       |
| `import-csv.spec.ts`                                                   | Messy windows-1252 semicolon file; assumed badges; delimiter override logged                                                                       |
| `import-xlsx.spec.ts`                                                  | Merged two-row header flattened; additional-table issue; legacy .xls; table chosen in the preview                                                  |
| `import-geojson.spec.ts`                                               | Geometry column; invalid-geometry issues; legacy CRS issue                                                                                         |
| `check-review.spec.ts`                                                 | Rule-ID counts; Save disabled without a reason; Log shows old/new/reason/time; accept; exclude; revert creates a compensating entry; lineage panel |
| `process-extract.spec.ts`                                              | psia → kPa values checked; conversion logged with factor and citation; gauge → absolute refused with a fix; filter changes the row count           |
| `export-excel.spec.ts`, `export-csv.spec.ts`, `export-geojson.spec.ts` | Download the package → Node verifies `CHECKSUMS.sha256` → Python oracle and LibreOffice round trip → in-app report says Validated                  |
| `export-bi.spec.ts`                                                    | Power BI and Tableau (decision D-41): every read-back check passed in both editions; `check_bi.py` reads the byte-order marks, every value in the profile's forms with its digest, the field list against the manifest with the latitude and longitude roles, and the script's types |
| `methods.spec.ts`                                                      | Calculation methods (decision D-42): in both editions, the register's version and SHA-256, its categories, a unit conversion's formula, sources, uses, cases and file, the tangent plane's cases, tolerances and input, a gas's properties with a tolerance for each column, a cargo of LNG and its density against the standard's example and the laboratory's measurements, and the emissions of a cargo against the methodology's example |
| `local-time.spec.ts`                                                   | Local times (decision D-43): in both editions, a plant's log read in London's zone, chosen by country, each tag a series; the preview's counts and rows; each instant in the grid through the repeated hour; a skipped time refused with its reason, then the times read at a fixed offset |
| `production-days.spec.ts`                                             | Production days (decision D-44): in both editions, a meter's volumes by gas day from 06:00 in Berlin, the day start and the zone chosen, the preview waiting for a zone; hourly resamples without days; each day's volume and rows in the grid through the 25-hour day; times before the registry's first year refused with their reason, then resampled at a fixed offset |
| `time-weighted.spec.ts`                                               | Time-weighted values (decision D-45): in both editions, two wells read at irregular times previewed by day held and in a straight line, the question of how values go between readings asked only for a time-weighted value; the oil's total over time in barrels, the pressure's time-weighted mean and the hours with a value in the grid, a day without rows marked as a gap; a daily report's dates by month, each date's value held for its day |
| `historian.spec.ts`                                                   | Historian exports (decision D-46): in both editions, a long export previewed with its tag as the series key, its times as date-times of `d-mon-y` with the two-digit years assumed and its states as null markers; imported with a state's cell empty, the pressure tag's five missing hours found as one gap and the tags' shared times not taken for duplicates; a wide export's states as null markers of their own columns, and a column of states alone kept as text |
| `releases.spec.ts`                                                    | Built-in rule packs side by side (decision D-47): in both editions, a new project's status bar naming generic-dq 0.3.0 and the update disabled, the SCADA log's clock changes found on 2 rows with the offsets named; a project saved before D-47 naming generic-dq 0.1.0 with newer releases, checked without TW-TIME-008, moved to the latest with a reason, then checked with it |
| `daily-reports.spec.ts`                                               | Daily reports (decision D-48): in both editions, a month's report sheets previewed as one dataset with their report dates and without their totals rows, the columns, rows and Properties' source; a cell's and a date's lineage named by sheet; one sheet read alone with its totals row, its overrides logged; the summary chosen first, then a day read with the others |
| `scada.spec.ts`                                                       | SCADA exports (decision D-49): in both editions, a historian table previewed with its milliseconds as Unix times and its OPC DA codes as the quality column, its two lost-link and two last-usable readings flagged, and one corrected by an edit; a flow computer log previewed with its seconds as Unix times, its meter as the series key and its OPC UA status names as the quality column, its bad and uncertain readings flagged |
| `compare.spec.ts`                                                     | Comparison (decisions D-19, D-51 and D-55): in both editions, two imports of one file by position, the edit that sets them apart explained, then as totals per well; a historian's flow as volumes per gas day against the volumes accounting reported, the columns paired as suggested, refused without a tolerance, then each meter and day within 1 %, every figure as worked out from the two files alone, the day with lost readings and the one never reported among the differences; then the totals of the whole gas days per meter within 5 % or 20 Mscf; then LNG cargoes as the ship and the terminal have them, the four values paired and the split of the energy proposed, every figure as worked out from the two files alone, the energy in MWh found beyond the factors, corrected in the grid and compared again, and by ship the one that measures less each time |
| `reports.spec.ts`                                                     | Daily and monthly reports (decision D-52): in both editions, the last day of a field's month refused while a well has two rows on it, then reported, with its totals, change, month to date and notes on the screen; its workbook and a month's, exported and worked out again from the field's own file by `check_report.py`; the settings changed and the export disabled until the report is made again; each project's own reports and packages; a Reviewer who may make a report and not export it; and a dataset without a date or a number |
| `gas-properties.spec.ts`                                              | Gas properties (decision D-53): in both editions, a chromatograph's day with each header's component proposed and C6+ left to choose, no reference temperature assumed, 20 hours equal to the calorific value the analyser printed and four without properties, each reason in the notes; the export read by the Python oracles; then conventions at 25/0 °C taken up by the form, the standard's example 3 in fractions without a unit to the digits it prints, a wrong unit and another temperature refused with the engine's words, and the conventions not changed while the step stands |
| `lng-energy.spec.ts`                                                  | LNG energy (decision D-54): in both editions, a terminal's 16 cargoes with each column proposed for its use and nothing of the contract assumed; 12 energies against the stated ones, eight equal to the last MMBtu and four wrong ones by their deviations; four cargoes without an energy, each reason in the notes; the export read by the Python oracle; then stated densities and calorific values with a gauge pressure, by the conventions of the contract, the unit of the energies at another refused, and the handbook's cargo to its digits |
| `boil-off.spec.ts`                                                    | Boil-off (decision D-56): in both editions, a ship's noon reports with the columns proposed and the capacity asked for; as sent, what looks like a slip in them, by the times and by the stated hours; put right by an edit and an exclusion, every figure as worked out from the file alone; one row for each passage left by a filter, and its export read by the Python oracle; then passages with hours off hire against an amount per day, the rate as a share of the cargo loaded and of what was on board, and a share of nothing refused |
| `emissions.spec.ts`                                                   | Emissions of LNG cargoes (decision D-57): in both editions, a plant's register with a source proposed for each column and the rest asked for; as sent, the cargoes that lack a value or state what cannot be, each with the way to its cell; put right by edits and an exclusion, the statements of its 14 cargoes, their package worked out again from the register alone by `check_statement.py`, and the one intensity that the plant states wrongly; then a figure typed for every voyage with a slip that the ship measured, the statement of one cargo in a package of its name, and a Reviewer who may work statements out and not export them |
| `project-roundtrip.spec.ts`                                            | Save `.twp` → reload page → open → same issues, audit and digests                                                                                  |
| `project-tamper.spec.ts`                                               | Modified original → read-only with TW-PRJ-001; edited audit line → TW-PRJ-002                                                                      |
| `a11y.spec.ts`                                                         | WCAG 2.2 AA (decision D-26): axe's A and AA rules at any impact on every view, dialog and menu in both themes and densities; 24-pixel targets; focus ring 3:1, never covered; panels and map without dragging; reflow at 320 pixels, of the page, of 30 dialogs, of the boil-off and the emissions form with what their rows come to, of the comparison's form with the split of a difference and of the emissions statements once exported; text spacing; keyboard-only golden path |
| `methane-technologies.spec.ts`                                         | Technology library (decision D-34): cited values; edit, add (refused without a reference), remove and put back with reasons; log entries; saved and reopened |
| `methane-roles.spec.ts`                                                | Methane roles (decision D-35): roles given with reasons, one refused for want of a technology; summary, conflicts and tree; a conflict's row opened in the grid and corrected; log entries; saved and reopened |
| `methane-reconciliation.spec.ts`                                       | Reconciliation settings (decision D-36): the last calendar year offered; too few draws refused with the engine's words; set and changed with reasons; log entries; saved and reopened |
| `methane-reconcile.spec.ts`                                            | Reconciliation (decision D-36): settings asked for first; three roles and the settings set; each site's values worked out by hand from the rows, with ranges; the gap chart's sites ranked by gap and read out from the keyboard and the pointer; a site's rows picked from the table and the chart, a row opened in its dataset at the cell that left it out, and the rows as they are after a change; the other assumptions; each dataset's rows counted and left out; a change marked and reconciled again; nothing logged. Investigations (decision D-37): the sites that call for one; two recorded, one refused an uncertainty of 0 with the engine's words; the sites and totals after the adjustments worked out by hand; an investigation in a site's rows; one removed; the log; saved and reopened. Coverage (decision D-39): the OGMP pack's four rules with their severities and titles, a site measured far above its inventory on one visit wanting another, its rows shown from the finding, the others finding nothing |
| `methane-signals.spec.ts`                                              | Operating hours from run signals (decision D-50): in both editions, the run statuses of three compressors kept on change given the operating data role, the columns found, each state with its rows and a meaning to start from; each site's hours, those not known and its share as worked out from the file half hour by half hour; a site's rows by compressor with the longest reading's row opened; a state given another meaning, logged and reconciled again; the verifier package's hours worked out again by the checker; saved and reopened. A power held to a threshold in a column a step made, one that is not a number refused with the engine's words, and the step not removed while the role names its column |
| `methane-attribution.spec.ts`                                         | Attribution settings and the wind direction column (decision D-38): the usual settings offered; a near distance beyond the radius and one that is not a number refused with the engine's words; set and changed with reasons; a wind direction column offered from numbers with no unit, filled in, given and taken away; log entries; saved and reopened. Attribution: settings asked for first; plumes worked out by hand, attributed, ambiguous, unattributed and not placed; the map's measurements, equipment and lines; the list by status; a plume's candidates picked in the list and on the map; each dataset's rows; a change marked and attributed again; nothing logged. Reconciled: the plumes naming no site left out without settings, counted where attributed with them, the others left out saying why, and a site's rows saying which were attributed |
| `methane-export.spec.ts`                                               | Reconciliation report, OGMP workbook and verifier package (decision D-40): the exports disabled without settings; an inventory and a survey reconciled, the report, the workbook and the verifier package exported, every read-back check passed and two sites to investigate; each package downloaded and checked by `check_methane.py` (checksums, manifest, audit links, the PDF through pypdf and poppler, the workbook through openpyxl: its nine sheets, frozen headers, filters, numbers and days, the summary, the sites, one visit a site and every checksum; the verifier package's JSON against the manifest, both rows files through the csv module, each row counted for its site and day, and both source files against their folders); three `export.create` in the log; the buttons disabled for a Reviewer |
| `large-file.spec.ts` (`@slow`)                                         | 1 M-row import timing, grid latency, memory-budget fallback                                                                                        |

The oracle comparisons:

- **Python** reimplements §9.4 (`tests/oracle/canonical.py`). A Vitest test cross-checks it against the TypeScript implementation on 10,000 random values.
- **LibreOffice** round trip (`--convert-to csv`) compares row counts, headers and dates exactly, and numbers within a relative 1e-12, because spreadsheet text output may shorten digits.

### 13.4 One command

From `tracewell/`: `npm ci && npm test`. `scripts/test-all.mjs` runs, failing fast and printing a summary table:

1. hygiene check
2. licence check
3. `tsc --noEmit`
4. `eslint . --max-warnings 0`
5. native (slice 2): `cargo test --release`, then the release build of `crates/tracewell-engine`, so step 7 runs the parity suite against the current binary. `--skip-native` leaves it out on a machine without Rust; the parity suite is then reported as skipped.
6. sbom (slice 5): `node scripts/sbom.mjs` builds and checks both editions' bills of materials and licence texts against that build's crates (decision D-24). `--skip-native` leaves it out too.
7. `vitest run` (architecture, unit, property, golden, conformance)
8. `vite build`, which writes the Lite edition's bill and licence texts
9. `playwright test`, including the oracles. Uses `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers` and never runs `playwright install`.

`@slow` tests run with `npm run test:slow`.

### 13.5 Definition of done (slice 1)

- `npm test` is green in this container.
- Every fixture matches its expected file.
- Every export profile passes in-app read-back and both independent oracles.
- `.twp` round-trips with identical digests; tampering is detected.
- No off-origin requests.
- Benchmark figures are recorded.
- The slice is labelled **prototype** per PRD §6.

---

## 14. Libraries and licences (slice 1)

Versions verified with `npm view <pkg> version license` on 19 October 2026. Each pin is at least two weeks old, except react-resizable-panels 4.14.2 and lucide-react 1.52.0, which were published on 2 and 4 October 2026, about 15 days before this check; they are kept as the newest stable releases. Pins are exact and the lockfile is committed. On 28 October 2026 (slice 2), `npm audit` reported advisories in zod 4.6.5 (memory exhaustion while validating oversized collections, reachable through a crafted project file) and in the Vite 8.3.0–8.3.2 development server; they were fixed by moving to zod 4.6.7 and vite 8.3.4, both more than two weeks old, and hyparquet 1.31.3 with hyparquet-writer 0.16.11 were added for Parquet.

**Runtime (shipped)**

| Package                 | Version                       | Licence | Purpose                                                                                   |
| ----------------------- | ----------------------------- | ------- | ----------------------------------------------------------------------------------------- |
| react                   | 19.3.0                        | MIT     | UI                                                                                        |
| react-dom               | 19.3.0                        | MIT     | UI                                                                                        |
| zustand                 | 5.0.15                        | MIT     | UI store (summaries, selection, layout)                                                   |
| @tanstack/react-virtual | 3.14.13                       | MIT     | Virtualised DOM grid, issues and log lists (ARIA grid; chosen over canvas grids for WCAG) |
| react-resizable-panels  | 4.14.2                        | MIT     | Keyboard-resizable enterprise layout                                                      |
| lucide-react            | 1.52.0                        | ISC     | Icons                                                                                     |
| fflate                  | 0.8.3                         | MIT     | Deterministic ZIP and DEFLATE (XLSX, `.twp`, packages)                                    |
| saxes                   | 6.0.0 (+ xmlchars 2.2.0, MIT) | ISC     | Streaming XML for the XLSX and KML readers; no DTD or entity expansion                    |
| @noble/hashes           | 2.4.0                         | MIT     | Incremental SHA-256 in worker and Node (pure JS, audited)                                 |
| @streamparser/json      | 0.0.26                        | MIT     | Streaming GeoJSON features and JSON records                                               |
| zod                     | 4.6.7                         | MIT     | Schemas for manifests, rule-packs, steps, decisions, audit entries                        |
| hyparquet               | 1.31.3                        | MIT     | Parquet reader for export read-back and Parquet import (slice 2)                          |
| hyparquet-writer        | 0.16.11                       | MIT     | Parquet writer for the Parquet export profile (slice 2)                                   |
| maplibre-gl             | 6.16.0                        | BSD-3   | Map view (slice 3), loaded only when a map tab opens; its worker is a same-origin file   |
| pmtiles                 | 4.5.0 (+ fflate)              | BSD-3   | Reads a basemap from a local PMTiles file through MapLibre's protocol hook (slice 3)      |

**Development and test only**

| Package                        | Version | Licence                         | Purpose                                                                |
| ------------------------------ | ------- | ------------------------------- | ---------------------------------------------------------------------- |
| typescript                     | 6.0.3   | Apache-2.0                      | Compiler (typescript-eslint 8.71 supports < 6.1)                       |
| vite                           | 8.3.4   | MIT                             | Development server and build (Node ≥ 22.12)                            |
| @vitejs/plugin-react           | 6.1.1   | MIT                             | React transform                                                        |
| vitest                         | 5.0.3   | MIT                             | Unit, golden, property and conformance tests                           |
| @vitest/coverage-v8            | 5.0.3   | MIT                             | Coverage                                                               |
| @playwright/test               | 1.56.1  | Apache-2.0                      | E2E; matches chromium-1194 at /opt/pw-browsers                         |
| @axe-core/playwright           | 4.13.0  | MPL-2.0 (unmodified, test only) | Accessibility smoke test                                               |
| fast-check                     | 4.10.2  | MIT                             | Property tests                                                         |
| papaparse                      | 5.7.0   | MIT                             | Differential test oracle for the CSV tokenizer and writer; not shipped |
| @types/papaparse               | 5.5.2   | MIT                             | Types                                                                  |
| eslint                         | 10.12.0 | MIT                             | Lint                                                                   |
| @eslint/js                     | 10.0.1  | MIT                             | Lint configuration                                                     |
| typescript-eslint              | 8.71.0  | MIT                             | TypeScript lint                                                        |
| eslint-plugin-react-hooks      | 7.1.1   | MIT                             | Hooks lint                                                             |
| globals                        | 17.13.0 | MIT                             | Lint globals                                                           |
| prettier                       | 3.9.9   | MIT                             | Formatting                                                             |
| @types/node                    | 22.20.5 | MIT                             | Node 22 types                                                          |
| @types/react, @types/react-dom | 19.3.0  | MIT                             | Types                                                                  |

**Native engine crates (slice 2, checked on crates.io on 28 October 2026; miniz_oxide, regex and ed25519-dalek checked on 27 November 2026).** Pins are exact in `Cargo.toml`, and each is at least two weeks old. `Cargo.lock` is generated on each machine and not kept in the repository, because it lists crates for every target platform, including ones Tracewell never builds; `npm run check:licences` classifies the resolved tree with `cargo metadata`, and the Desktop edition's bill of materials is generated from the build's own Cargo.lock (decision D-24).

| Crate                 | Version   | Licence                   | Purpose                                                                                                                                                                                                              |
| --------------------- | --------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| duckdb                | 1.10506.0 | MIT                       | DuckDB 1.5 (bundled) with the Parquet and JSON extensions linked in, Arrow appender, Arrow scalar functions. Version 1.20000.0 was rejected: a development build                                                     |
| serde_json            | 1.0.154   | MIT OR Apache-2.0         | Protocol messages; `float_roundtrip` for exact numbers, `preserve_order` for the order of members                                                                                                                    |
| sha2                  | 0.11.1    | MIT OR Apache-2.0         | SHA-256 of files, audit chain and packs                                                                                                                                                                              |
| memchr                | 2.8.3     | Unlicense OR MIT          | Fast delimiter and quote search in the CSV reader                                                                                                                                                                    |
| unicode-normalization | 0.1.25    | MIT OR Apache-2.0         | NFKC for unit names, as the TypeScript `normalize('NFKC')`                                                                                                                                                           |
| miniz_oxide           | 0.8.9     | MIT OR Zlib OR Apache-2.0 | DEFLATE in the ZIP reader and writer: workbooks, KMZ, zipped Shapefiles and project files                                                                                                                            |
| regex                 | 1.13.1    | MIT OR Apache-2.0         | The regular expressions of detection, unit names, number formats and CRS names, as the TypeScript code writes them                                                                                                   |
| ed25519-dalek         | 3.0.0     | BSD-3-Clause              | Verifying rule-pack signatures (decision D-17), without its default features. It brings curve25519-dalek 5.0.0 (BSD-3-Clause), ed25519 3.0.0 and signature 3.0.0 (Apache-2.0 OR MIT) and subtle 2.6.1 (BSD-3-Clause) |

**System test oracles (already installed, not distributed).** Python 3.13 with openpyxl 3.1.5 (MIT); LibreOffice 24.2.7 (MPL-2.0, run as an external program).

**Planned for later slices (checked 19 October 2026).**

- npm: @tauri-apps/api 2.12.4 (Apache-2.0 OR MIT). maplibre-gl and pmtiles were adopted in slice 3 (checked 17 November 2026: maplibre-gl 6.16.0, the newest release at least two weeks old, with its MIT, ISC and BSD dependencies). proj4 is not needed: decision D-15.
- Rust crates (crates.io): none. Workbooks are read and written by ports of the TypeScript reader and writer, and ZIP archives by the engine's own code, so `calamine`, `rust_xlsxwriter` and `zip` were not adopted.
- DuckDB's spatial extension needs a licence review first, because it links GEOS (LGPL-2.1).

**Rejected.**

| Package                | Reason                                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `xlsx` 0.18.5          | Stale on npm                                                                                                                                 |
| exceljs                | Last release 2023; whole workbook in memory; heavy dependency tree                                                                           |
| jszip                  | Redundant; dual MIT/GPL                                                                                                                      |
| comlink                | The in-house RPC mirrors Tauri invoke/events exactly                                                                                         |
| apache-arrow (slice 1) | Not needed until Parquet and native interop. The column store keeps Arrow-compatible layouts (values + validity), so adoption is mechanical. |
| @duckdb/duckdb-wasm    | See §3                                                                                                                                       |
| canvas data grids      | Weaker WCAG story                                                                                                                            |

**Why in-house CSV and XLSX code.**

- exact source locators;
- the same streaming API in Node and the worker;
- access to merged cells, number formats and the 1904 date system (FR-IMP-05);
- deterministic writer output with frozen header and filter (FR-EXP-02);
- a small software bill of materials.

The risk is controlled by differential and oracle tests.

---

## 15. User interface (slice 1)

Layout follows PRD §11.2. This is the default layout; panels can be docked elsewhere or hidden, and layouts saved by name (decision D-27):

```text
┌ File  Edit  View  Data  Help ─────────────────────────────────────────────────────────────┐
├ [Import] [Check] [Review] [Process] [Extract] [Export]          Rules: generic-dq 0.1.0     ┤
├ PROJECT TREE ─────┬ Tabs: Data | Import | Issues | Export centre ┬ PROPERTIES ─────────────┤
│ Sources (sha256)  │                                              │ Column / cell / issue   │
│ Datasets          │                                              │ detections + lineage    │
│   └ Steps         │                                              │                         │
│ Exports           │                                              │                         │
├───────────────────┴──────────────────────────────────────────────┴─────────────────────────┤
│ ISSUES | LOG | JOBS                                                                         │
├────────────────────────────────────────────────────────────────────────────────────────────┤
│ ● Offline  Saved 10:42  Rules generic-dq 0.1.0  Units SI  Conventions: not set  12,345 rows  3 assumed │
└────────────────────────────────────────────────────────────────────────────────────────────┘
```

**Menus**

| Menu   | Items                                                                                                                                                       |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| File   | New project, Open project…, Save project, Import file…, Export…, Project area…, Conventions…, Switch profile…                                               |
| Edit   | Edit cell, Undo last change… (Ctrl+Z; a revert with a reason), Redo last undone change… (Ctrl+Y; the change made again, decision D-28)                      |
| View   | Project, Properties, Issues, Log and Jobs panels; Map, Issues register, Command palette… (Ctrl+Shift+P), Light/Dark theme, Compact/Comfortable density, Panels…, Panel sizes…, Layouts…, Language… |
| Data   | Run checks, Install rule-pack…, Mapping templates…, Recipes…, Convert units…, Transform coordinates…, Local time…, Calculate column…, Gas properties…, LNG energy…, Boil-off…, Emissions of LNG cargoes…, Join columns…, Filter…, Columns…, Resample…, Contract…, Exclude rows…, Override detection… |
| Review | Compare… (two datasets, stages or periods, by every column or by chosen values within a tolerance, decision D-51, a value's difference split by its factors, decision D-55); Sign off dataset… (a Reviewer only); issues are commented on and assigned from their details                    |
| Methane | Technology library… (FR-MET-01; decision D-34); Dataset role…, Sites and sources (FR-MET-02; decision D-35); Reconciliation settings…, Reconcile (FR-MET-04 to FR-MET-07, FR-MET-13; decision D-36); Attribution settings…, Attribute (FR-MET-03; decision D-38) |
| Reports | Daily or monthly report… (FR-EXP-02; decision D-52); Emissions statements of LNG cargoes… (decision D-57) |
| Help   | Keyboard shortcuts, Calculation methods… (FR-PRC-05; decision D-42), Open-source licences, About Tracewell (owner's name); the last two link to the bill of materials and licence texts (decision D-24) |

Other menus from the PRD (Analysis, Map, Tools) appear when they have content. Commands the role at work may not use are disabled (decision D-18); the status bar names who is working and their role, and a banner says when a Reviewer or Viewer mode is on.

**Map view (slice 3; FR-MAP-01 to FR-MAP-04).** View › Map opens a tab for the active dataset. It draws what `getPlaces` gives for the working or the output stage (section 7.6) with MapLibre, as points, lines and polygons in the accent colour of the theme in use, light or dark, fitted to them when first shown; a status line says how many rows are placed and from which CRS. A stage of more than 20,000 places is first fitted to the box `getDensity` gives at level 0; then, each time the view moves, the view asks `getDensity` for the cells in view at three levels above the zoom. When 20,000 rows or fewer are in view, it draws them from `getPlaces` with the view's box; otherwise it draws the cells, shaded by the logarithm of their count, and the status line says to zoom in or click a cell, which zooms to it. The engine counts the cells on demand, in place of vector tiles made in advance, so nothing is generated or stored and the counts always match the stage. When nothing can be placed, it shows the engine's reason and fix. Clicking a place selects that row's coordinate cell: the properties panel shows its lineage and an open grid scrolls to it; a cell selected anywhere marks its place on the map, larger and in the text colour, since red, amber and green mean status. Without a basemap a graticule every 10° shows where the map is; Basemap chooses a local PMTiles file, raster or vector, and any vector schema is drawn plainly (a fill and a line for each source layer, water as water), with the attribution the archive names. Draw area turns a drag into a box in WGS 84 longitude and latitude; the view previews the filter step it makes (rows whose geometry meets the box, or whose point is inside it) with the rows it keeps, and Filter… asks for a reason and applies it. A box filters only data whose positions needed no transformation; for other data the view says to transform the coordinates to EPSG:4326 first. MapLibre is in its own code-split chunk, so the rest of the application does not load it. The browser tests draw the map with WebGL in headless Chromium (SwiftShader), load a generated PMTiles file, click a place, draw a box and apply the filter, show 25,000 wells as density cells and click one to see its wells, on both engines, and the accessibility scan includes the map.

**Chart view (slice 5; FR-MAP-01, UI-05; decision D-31).** View › Chart opens a tab for the active dataset. It draws number columns of the working or the output stage against a date, date-time or number column, chosen by default from the column marked as time, then any date, then a number that is not a measure. The first three measures are plotted, and up to six can be chosen. Each column has a panel of its own on one shared x axis, its line in the accent colour, broken where a row has no number, and the status line says how many rows are charted and when a long series is drawn from each pixel column's first, last, least and greatest values. A point clicked, or Enter at the keyboard cursor, selects that row's cell; a cell selected elsewhere is marked on every panel. A drag, the zoom buttons, + and − or the From and To fields narrow the range, and Filter to range… makes it a filter step with a reason. While a new range loads, the last chart stays, faded. The browser tests chart, link, zoom and filter on both engines, and the accessibility scan includes the chart.

**Keyboard.** F10 or Alt focuses the menu bar; F6 cycles regions; Ctrl+O, Ctrl+S, Ctrl+I and Ctrl+E; Ctrl+Z undoes the last change and Ctrl+Y redoes it, except in a text field, where they undo and redo the typing; Ctrl+Shift+P opens the command palette; Enter or F2 edits a cell; Esc cancels.

**Command palette (slice 5; UI-06).** Ctrl+Shift+P, or View › Command palette…, lists every command of the menus as "Menu › Label" with its shortcut, and runs the chosen one through the same runner as the menus, so a command does exactly what its menu item does. Typing filters the list: every word of the query must appear in the menu and label. Commands that can run come first; then a label that starts with the query, then one with a word that starts with its first word, then the menus' order. With nothing typed, the commands run from the palette this session come first. A command the state or the role does not allow is listed and marked "not available now", never hidden and never run. The palette is a WAI-ARIA combobox over a listbox: Up and Down move the active option, Enter runs it, Escape closes. The search is a pure function (`ui-shell/palette.ts`) with unit tests; the browser tests run a command from the keyboard in both editions, and the accessibility scan includes the open palette.

**Docks and layouts (slice 5; UI-06; decision D-27).** Project, Properties, Issues, Log and Jobs sit in three docks, left, right and bottom, as the default layout above. View › Panels… (or the button at the end of a dock) puts each one in any dock or hides it. A dock of several panels shows them as tabs, and an empty dock takes no room. View › Project panel … Jobs panel bring a panel forward, and a hidden one back. View › Panel sizes… sizes the docks in use. View › Layouts… saves the layout under a name, and applies or deletes saved ones. The layout and the saved ones are interface preferences kept on the computer, not in the project.

**Languages (slice 5; UI-09; decision D-29).** View › Language… chooses the interface's language: English, or one of the two pseudo-languages that check translation and mirroring. Every message of the frame goes through the translation, from English text as its identity, and `npm run i18n:template` lists them for translators. In a right-to-left language the frame is mirrored: docks, menus, tabs and grid columns run from the right, and Left and Right follow the eye. The frame, the views and the engines' error messages are translated, and so are the engines' other texts: a job's phase, a cell's locator, why a map or an export is refused, an issue's texts, a step's description, a recipe's plan and the reasons a unit conversion is refused. Evidence stays in English: how a detection was reached, a reader's notes and an export's read-back checks.

**Sites and assets (slice 5; FR-PRJ-05; decision D-30).** Data › Site and asset… places the dataset at a site and, within it, at an asset such as a well, a meter or an LNG train, with a reason. The project tree then groups the datasets: each site, its assets, and the datasets at each, sorted by name for the interface's language. A dataset at no site stays directly under Datasets. Placing changes no value or check, and the project file keeps it.

**Jobs (slice 5; NFR-05; decision D-33).** The Jobs panel lists every job of the session, newest first, with its state and progress. Cancel stops a running or paused job. An import, a check run, an export, a save or an opening has Pause too: the job reads "pausing" until it reaches its next pause point, then "paused", and Resume lets it go on. While a job is paused, anything that would change the project or start a job is refused with what to do, in the error banner; the views, the map and the log can still be read. The live region says when a job pauses and when it goes on.

**Comparison (slice 4, R2 and R3; FR-AUD-05, FR-CNV-03; decisions D-19, D-51 and D-55).** Review › Compare… opens a tab that sets two datasets, two stages of one dataset or two periods side by side. Each side takes a dataset, a stage and, if wanted, a period by its first and last day; a dataset that is resampled starts at its output, the periods. What to compare is every column both sides have, cell by cell, or chosen values within a tolerance: a number column of each side, with a percentage of the right's value, an amount in the right's unit, or both. The view suggests the pairs. The key is the ID columns both sides name alike, or else the first ID column of each, and the two time columns, whatever their names; a comparison cell by cell starts without a key, as two versions of one file match by position. The first value is two amounts of one quantity, such as a flow's total over time and a reported volume. The tolerance is left empty, and a limit that is not a number is refused with the engine's words. The answer starts with the summary. For chosen values it then gives a table of them and one by each key column: the rows that agree and those covered in part, the two sides, their difference and its percentage, and the values on one side only, with each row's difference drawn as a bar on one scale either side of a line. The differences come last, each saying what differs, by how much and why. The figures of a table share the decimals of its largest value, and what is not zero never reads as zero. Where one of the values is the product of others, as a cargo's energy is of its volume, density and calorific value, the form offers to split its difference by them (decision D-55), and for two datasets of cargoes it starts with these four values and that split. The answer then has a table of what each factor makes of the difference and what lies beyond them, for all rows, and one for each key column with every part drawn on one scale. In a row beyond its tolerance the largest part is marked, and each energy among the differences says its parts. The tab keeps its form and its figures while another is in front, and a note says when the project or the form has changed since the figures were made. Nothing is recorded, so every role may compare.

**Daily and monthly reports (R2; FR-EXP-02; decision D-52).** Reports › Daily or monthly report… opens a tab for the active dataset and makes a report of its last day with a row. The settings start from the columns: the time column says the day of each row; the ID columns name each series, or in a file of one day the text columns headed as a well or a meter are; and the number columns marked as measures are the values, amounts and rates as totals, stocks and counters by their last value, anything else as a mean. The analyst chooses a day with its month to date or a month, the columns and how each value adds up; Make report makes it again. The result says the days and rows it covers and lists each value over all the series, each series, each day, and the notes, up to 500 series and 500 notes. A report made with other settings, or before the project changed, says so and cannot be exported until it is made again. Export writes the workbook, shows its progress and its read-back checks, and saves the package. The Export centre shows the profile with Open the report. The settings and the latest report last for the session, each project's its own. Any role may make a report, and a Reviewer or a Viewer may not export it.

**Gas properties (R3; FR-CNV-01, FR-CNV-03; decision D-53).** Data › Gas properties… lists the number columns of the active dataset in %, fraction or ppm, or without a unit, each with the component its header names. The analyst corrects them; a column left at Not in the composition is not read. If one of the composition's columns has no unit, the form asks what those hold. It asks for the tolerance of the total and for the two reference temperatures, which it fills in from the conventions the dataset works to and otherwise leaves to choose. Under them the dialog says, in a live region, what is still to choose, or a refusal with its fix, or what the step makes of the rows: how many get properties, and which get none and why. The properties are a table of check boxes, each with its unit and the name of its column, which follows the temperatures until it is typed. Component data opens to what the data are, their release and their sources. The preview gives the step in words, with the first rows. Calculate… asks for a reason.

**LNG energy (R3; FR-CNV-01, FR-CNV-03; decision D-54).** Data › LNG energy… recalculates the energy of each row's cargo, one part of the formula after another: the volume, the density and the calorific value, the displaced gas with the gas to the engine room, and the energies with the stated values to compare. Each field offers the number columns in a unit of its kind and starts with the one its header names. The form asks whether the LNG was loaded or unloaded, for the reference temperatures, for what the displaced gas is taken as and for the unit of the energies. It fills in only what the conventions the dataset works to say. A field for the atmospheric pressure appears when the pressure of the gas is a gauge pressure. The live region says what is still to choose, or a refusal with its fix, or what the step makes of the rows: how many get an energy and what these add up to, what the stated energies add up to against them, the row that deviates most, and the rows without an energy with the reason for each. The new columns are a table of check boxes, as for gas properties, and only what the choices allow is listed. Data opens to what the tables of both standards are, their releases and their sources. The preview gives the step in words, with the first rows. Calculate… asks for a reason.

**Boil-off (R3; decision D-56).** Data › Boil-off… works out how much LNG was lost from one reading of the tanks to the next, or over each passage. The form starts with what the headers suggest that a row states: a reading, or a passage with the quantities before and after it. Each field offers the columns in a unit of its kind and starts with the one its header names: the quantities, the times or a column that states how long it took, and what was put in and taken out. For readings, check boxes choose the columns that tell series apart. What the rate is a share of has to be chosen: an amount in a column, one typed, or what was there first. The guaranteed boil-off is a share or an amount per day, typed or in a column, with a column of the time that does not count. The live region says what is still to choose, or a refusal with its fix, or what the step makes of the rows: how many have values and why others have none, what looks like a slip, what boiled off in all against what was guaranteed, the rows with the most, and how the time was counted. The new columns are a table of check boxes, as for gas properties, and only what the choices allow is listed. The preview gives the step in words, with the first rows. Calculate… asks for a reason.

**Emissions of LNG cargoes (R3; decision D-57).** Data › Emissions of LNG cargoes… adds up what each cargo's chain and its ship emitted. The form starts with the columns of the energy delivered, the LNG and the energy loaded, and with a source for each column whose header says where and what was burned or emitted. What a header cannot say is asked: the kind of engine, whether methane is added or already counted, which energy a figure is for, whether an empty cell means none, whether the data are primary, the table of factors and the warming potentials. Sources are added and removed, and each may have a measured share and factor and a note that the statement prints. The shrinkage factors are asked for only where a figure is carried through a stage. Data opens to the factors and the warming potentials with their release and their sources. The live region says what is still to choose, or a refusal with its fix, or what the step makes of the rows: how many cargoes have a total and why others have none, what they come to, the least and the most for each MMBtu, and the cargoes that delivered more than was loaded. The new columns are a table of check boxes, as for gas properties. The preview gives the step in words, with the first rows. Calculate… asks for a reason.

**Emissions statements (R3; decision D-57).** Reports › Emissions statements of LNG cargoes… opens a tab for the active dataset, which follows its emissions step and leads to the dialog where there is none. The columns of the cargo, the ship, its IMO number, the ports and the days are proposed from the headers. Who states the emissions is always asked. Work out the statements lists every cargo: what it comes to, or what it lacks with the way to the cell. Each cargo with its values has a check box, and says so if it is named twice or delivered more than was loaded. The figures of one of them are shown as its document has them, by stage and by source, with the values changed by hand. Export writes the documents of the chosen cargoes, shows its progress and its read-back checks, and saves the package. Statements worked out with other settings, or before the project changed, say so and cannot be exported until they are worked out again. The Export centre shows the profile with the way to the view. Any role may work the statements out, and a Reviewer or a Viewer may not export them.

**Methane (R1; FR-MET-01, FR-MET-13; decision D-34).** Methane › Technology library… lists the project's technologies with their platform, coverage in time, detection threshold, quantification uncertainty, whether each counts as a site-level measurement and where it comes from (the library's value, changed, or added), and states the built-in library's version and SHA-256. An Analyst chooses a technology to change or adds a new one, removes one, fills the form again with the library's values, or puts back a built-in technology the project removed; each change asks for a reason, and a refusal shows the engine's message and fix in the dialog. A Reviewer or a Viewer reads the library without changing it.

**Methane roles (R1; FR-MET-02; decision D-35).** Methane › Dataset role… says what the dataset in front is to a reconciliation (an inventory of emission sources, the locations of sites, assets and sources, measurements from a technology of the library, or operating data) and which of its columns each part of the role reads: the site, asset and source, the emission rate and its uncertainty, the time, the operating hours and, for measurements, the direction the wind blew from. It shows the parts the chosen kind has, offers for each only the dataset's columns that fit it, read from the file or made by a step (text or whole numbers for names, numbers in a mass rate unit for a rate, numbers in percent for an uncertainty, dates for a time, numbers in hours for operating hours, numbers with no unit for a wind direction) and fills in those whose names suggest each part. The uncertainty can be chosen once a rate is. Operating data say where their hours come from, a column of hours or readings that say when equipment ran (decision D-50). For readings the dialog asks for their column, the column that names the equipment, or none when they are of the site itself, and when the equipment runs: above or below a threshold in the column's unit, or in some of the column's states, listed with their rows in a table where each is given a meaning, running, not running or not known, the common ones filled in. Apply asks for a reason, and a refusal shows the engine's message and fix in the dialog. Methane › Sites and sources lists every dataset with its role and a button to change it, counts the sites, assets, sources and conflicts, lists the conflicts in words, each with links that open its rows in the grid on the column the role names, and shows the tree: each site with the datasets that name it, opened to show its assets and their sources. The view reads the working data, so a correction made in the grid shows there at once. A Reviewer or a Viewer reads the roles without changing them.

**Reconciliation settings (R1; FR-MET-04 to FR-MET-07; decision D-36).** Methane › Reconciliation settings… shows the period a reconciliation covers, as its first and last days, the uncertainty of an inventory rate whose row states none, the number of Monte Carlo draws and their seed. A project without settings is offered the last whole calendar year, 30%, 10,000 draws and the seed 1, and says so. Apply asks for a reason and is disabled while nothing changed; a refusal shows the engine's message and fix in the dialog. A Reviewer or a Viewer reads the settings without changing them.

**Reconcile (R1; FR-MET-04 to FR-MET-07, FR-MET-13; decision D-36).** Methane › Reconcile opens the Reconciliation tab and runs a reconciliation, which the tab's Reconcile button runs again; Settings… opens the settings, and a project without them is told to set them first. While it runs, the tab says which site it has reached and Cancel stops it. The result has five parts. The totals of the compared sites: inventory, measured and gap, each in kg/h with its 95% range, and whether they agree, with how the ranges and the non-detects are counted. A gap chart (FR-MET-08), which ranks the compared sites by gap, the one measured most above its inventory first: each site's inventory, a square, and measured rate, a circle, on one scale from zero, and the gap on another with its zero line, each a mark on a line across its 95% range, with a legend. It draws at most the 30 sites whose gaps are largest either way, and says so; Up and Down, Home and End move through its sites, and a line under it reads out the site's values, as pointing at a site does; Enter, or a click, shows the site's rows. The sites, in a table, each site's name a button that shows its rows: the status, the inventory, the measured rate, the gap and the ratio, each a value over its range, the agreement, the visits, the measurements and non-detects, the operating hours and share, with the hours its run signals leave not known under them (decision D-50), and the screening detections. The measured rate under the other assumptions, for each compared site and in total: as reconciled, non-detects at zero, non-detects at the threshold, operating all the period. And the datasets read: each one's role, what it was used as, its rows, those counted, those left out by reason, and those given an assumed uncertainty or attributed to a site, or why it was not used, under a line that gives the attribution settings measurements naming no site were attributed by and how many sites, assets and sources the locations place (decision D-38), or says that the settings would attribute the measurements left out for naming no site. Values are shown to three significant digits in the language's number format, operating hours to the tenth. Reconciling records nothing, so every role may; when the project changes after a run, the tab says the result does not include the change until it is run again. A site's rows (FR-MET-08) show below the sites, with the focus on their heading: its inventory sources, with the uncertainty each was drawn with and why it was assumed; its visits, each with the rates it adds up, their rows and how many were attributed to the site by their positions; its screening detections, each saying whether its row named the site or it was attributed; its operating hours; what its run signals say (decision D-50), how long any of its equipment ran and for how long that is not known, then for each dataset and piece of equipment the hours running and not running, the longest time one reading holds with its row, and the readings; and its rows left out, by dataset and reason. Each row number opens its row in the dataset's grid at the cell the reconciliation read, or the one that left the row out; Close gives the focus back to the site's name. They are read from the rows as they are now, and say so when the project has changed since the reconciliation.

**Investigations (R1; FR-MET-09, FR-MET-13; decision D-37).** Below the sites, the Reconciliation tab says how many sites call for an investigation and how many of them are explained, and lists each site that calls for one or has one, then the investigations of sites the reconciliation does not list: why it calls for one (measured higher, measured lower, emitting but not in the inventory, detected by screening), the cause, the gap, the adjustment with its uncertainty, the gap and the agreement after the adjustment, and what was found. The totals give, beneath those as reconciled, the totals after the adjustments, and a site's rows begin with its investigation. For an Analyst, each line has Record… or Change…, and a site's rows Record an investigation… or Change the investigation…; they open the investigation's dialog, with the cause (none chosen at first, and Apply disabled until one is), what was found, the adjustment in kg/h (empty or 0 for none, below zero to lower the inventory) and its uncertainty (empty for none). Apply asks for a reason and is disabled while nothing changed; Remove… removes a recorded investigation, with a reason; a refusal shows the engine's message and fix in the dialog. What cannot be read as a number is sent as typed, so the engine says what is wrong with it. A Reviewer or a Viewer reads the investigations in the list and in a site's rows. Recording one marks the reconciliation as not including the change until it is run again.

**Coverage (R1; FR-MET-11; decision D-39).** Below the investigations, the Reconciliation tab says how many coverage rules find the sites short of what they expect, and from which rule-packs the rules come, and lists each rule: its severity, as a dot and a word, its title and ID; what it found, each finding about a site followed by Show the rows, which shows the site's rows as its name in the sites' table does, or Nothing found; why it asks; and its source, with the rule's and the pack's IDs and versions. A rule lists at most 1,000 findings and says how many more there are.

**Reconciliation report, OGMP workbook and verifier package (R1; FR-MET-12; decision D-40).** The Reconciliation tab's Export report exports the reconciliation report, its Export workbook the OGMP 2.0 workbook and its Export verifier package the verifier evidence package; all three are disabled for a Reviewer or a Viewer, for a project without settings and while an export runs, and the one running says Exporting…. Below the stale note, a section named after the output (Reconciliation report, OGMP workbook or Verifier package) shows the job's phase and progress with Cancel, or that it was cancelled and nothing was written; then whether the package validated, each read-back check with its label, the package's name, size and SHA-256, the reconciliation's SHA-256, the sites and those compared, and the open warnings counted, with Save package, or where it was saved. A package that fails validation is not offered, and the checks say why.

**Attribution settings (R1; FR-MET-03; decision D-38).** Methane › Attribution settings… shows how measurements that name no site are attributed: the radius within which a site, asset or source is a candidate, the near distance within which a candidate counts whatever the wind, and the wind tolerance, how far either side of the direction the wind blew from a farther candidate may lie. A project without settings is offered 200 m, 50 m and 45°, and says so. Apply asks for a reason and is disabled while nothing changed; a refusal shows the engine's message and fix in the dialog, and what cannot be read as a number is sent as typed, so the engine says what is wrong with it. A Reviewer or a Viewer reads the settings without changing them.

**Attribute (R1; FR-MET-03; decision D-38).** Methane › Attribute opens the Attribution tab and attributes the measurements that name no site, which the tab's Attribute button does again; Settings… opens the settings, and a project without them is told to set them first. While it runs, the tab says how many rows of measurements it has read and Cancel stops it. The result has five parts. A summary: how many measurements name no site and how many of them were attributed, ambiguous, unattributed or not placed, how many sites, assets and sources the locations place, the rules in words with the settings' figures, and that Methane › Reconcile counts a measurement attributed to a site there. A map, under its legend: the equipment in the accent colour, a point of it a square; each placed measurement by what became of it, in a status colour and a shape of its own, a disc when attributed, a ring when ambiguous and a ring round a dot when unattributed; and a line from each measurement to the nearest point of each of its candidates, solid when the candidate counts and dashed when the wind rules it out. It is drawn over the basemap chosen in the session and fitted to the measurements and their candidates, and the list is its table view. A measurement picked on the map, or in the list, which also moves the map to it, is ringed and drawn again above any other at its point, with its lines drawn heavier, the circles of the radius and the near distance, and the sector upwind of it within the radius, all on the plane tangent to the ellipsoid at it, the plane the engine decides on. Its candidates show below the map, with the focus on their heading: what it was attributed to, or why not, in a sentence; the wind; and each candidate's site, asset and source, distance, bearing, angle off the wind, whether it counts and why, and its locations row, which opens in the grid. Show in the grid opens the measurement's own row, and Close gives the focus back to it in the list. The list holds the measurements 100 to a page, each with its status, what it was attributed to (an ambiguous one names the sites of its candidates that count), the wind, how many of its candidates count and the nearest one's distance, and a filter shows one status at a time, with the count of each. Last, the datasets read: each one's role, its rows, and what became of them in words, or why it was not read. Distances and angles are shown to the tenth, in the language's number format. Attributing records nothing, so every role may; when the project changes after a run, the tab says the result does not include the change until it is run again.

**Design and accessibility.**

- Design tokens are CSS custom properties: a neutral palette with one accent, and red/amber/green only for status (UI-02).
- Tabular figures in numeric cells (UI-03).
- Light/dark themes and compact/comfortable density (UI-04). The browser's own parts of a control, such as the calendar button of a date field and the scroll bars, follow the theme (`color-scheme`).
- ARIA roles: `menubar`, `toolbar`, `tree`, `grid`, `tablist`, `dialog`, `status`.
- Every error shows what happened and how to fix it (UI-07), from `EngineError.fix`, in the language chosen when the engine sent its templates (decision D-29).
- WCAG 2.2 AA (UI-05, NFR-12; decision D-26), held by the audit that runs with every build and reported criterion by criterion in `docs/tracewell-accessibility.md`. Controls are at least 24 CSS pixels; text keeps 4.5:1 and field borders, splitters and the focus ring 3:1. View › Panel sizes… and a map area drawn with two clicks replace dragging, and a live region says when a job ends.

---

## 16. Risks and mitigations

| Risk                                                              | Mitigation                                                                                                                                                                                         |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript engine memory ceiling disappoints users with big files | Memory budget with partial import and an explicit issue; documented working envelope; `@slow` benchmarks; native engine starts in slice 2, here, headless                                          |
| Protocol shaped only by the TypeScript engine misses native needs | Files by reference, windowed reads, declarative steps and rules, `capabilities` from day one; spike three protocol methods in Rust + DuckDB at the start of slice 2; conformance suite is the gate |
| Double implementation of primitives (TypeScript and SQL)          | Small closed primitive set, each with a defined SQL template; shared fixtures and digests; the TypeScript engine stays as the Lite engine and reference, so the cost buys product value            |
| Bugs in the in-house CSV and XLSX code                            | Differential tests (papaparse), property tests, openpyxl and LibreOffice oracles, fixtures from two XLSX producers, every bug becomes a fixture                                                    |
| Wrong conversion factors                                          | Every factor cited and flagged exact or not; reference tests against NIST SP 811 values; convention and gauge guards refuse unsafe conversions                                                     |
| Determinism traps (time, map ordering, deflate, float formatting) | Injected clock and IDs; fixed ZIP and XLSX timestamps; pure-JS deflate; canonical number encoding; byte-equality tests                                                                             |
| Replay cost on open grows with project size                       | Fine for Lite sizes; slice 2 adds Parquet caches with digests so replay can be verified lazily or by sampling                                                                                      |
| UI scope creep                                                    | Fixed layout; only the tabs listed; command palette done (slice 5); docking done; i18n in parts                                                                                                    |
| Very fresh dependency versions                                    | Exact pins; lockfile; licence gate; fall back to Vite 7 if build issues appear; TypeScript held at 6.0.x                                                                                           |
| `@streamparser/json` is 0.0.x; saxes is rarely released           | Small surfaces behind adapters; oracle tests; replaceable (JSON.parse fallback for small files; another SAX parser)                                                                                |
| Desktop behaviour untested here                                   | Use only web APIs that WebView2 and WebKitGTK both support; Windows build runner before the desktop release                                                                                        |
| Spatial files not yet opened by GIS software in the suites        | Shapefile, KML and FlatGeobuf follow their published specifications, are read back by the product's own readers and by independent Python readers, and both engines write the same bytes; a GDAL read-back of each spatial profile joins the suites when the build runners carry GDAL |
| Power BI and Tableau files not yet opened by those programs in the suites | The profile writes the forms both programs document and types every column in a script, so nothing is detected; the files are read back by the product's own readers and by an independent Python reader, and both engines write the same bytes; an import into Power BI Desktop and Tableau Desktop joins the suites with the Windows build runner |
| Authorship constraint                                             | Hygiene check in `npm test`; About screen, LICENSE and NOTICE in the owner's name                                                                                                                  |

---

## 17. Roadmap of next slices

| Slice                 | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Exit evidence                                                             |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| **1 (this document)** | Core workflow end to end on CSV/TSV, XLSX and GeoJSON in the browser engine; `.twp`; validated export packages                                                                                                                                                                                                                                                                                                                                              | `npm test` green; oracles pass                                            |
| **2**                 | Native headless engine (Rust + DuckDB + Parquet) behind `stdioTransport`; conformance parity on slice 1 scenarios; 10 GB benchmark; Parquet working files and `.twp` caches (FR-IMP-09); recipes `.twr` with "only new or changed issues" (FR-RCP-01..03); autosave/crash recovery journal (OPFS / disk); `.xls`, Parquet and JSON import; Parquet export profile; mapping templates (FR-IMP-06); data health score (FR-VAL-05); CSV formula neutralisation | Parity suite green on both engines; benchmark published                   |
| **3**                 | CRS transformation (one exact implementation in both engines, decision D-15: done, the `transform_crs` step in both engines and the UI); map view with MapLibre and offline PMTiles, linked to the grid, and the draw-an-area filter (done, section 15); density view for large point sets (FR-MAP-03; done, section 15); the Shapefile export profile for QGIS and ArcGIS with its rules (FR-EXP-04; done, section 10.1); the Google Earth (KML) profile (done, section 10.1); the FlatGeobuf profile, which also replaces a Shapefile past 2 GB (FR-EXP-03; done, section 10.1); the GeoPackage profile on an SQLite file format writer and reader of our own (done, section 10.1, decision D-16); spatial import formats (FlatGeobuf, KML/KMZ, zipped Shapefiles, GeoPackage and GeoTIFF/COG done, FR-IMP-02, decision D-32)                                                                                                                                                                                                     | Spatial reference cases; GDAL read-back                                   |
| **4**                 | Conventions engine (FR-CNV; done: project conventions, section 7.5a; per contract and per rule-pack, decision D-23); signed `.twrules` rule-packs with offline install and policy lock (FR-RUL-01/02/04; done, decision D-17); local profiles with roles, Reviewer mode, sign-off stamps, assignment (FR-AUD-03/04; done, decision D-18); comparison view (FR-AUD-05; done, decision D-19); time-series resampling (FR-PRC-03; done, decision D-20); joins and calculated fields (FR-PRC-04; done, decisions D-21 and D-22); a register of the calculation methods with their sources, ranges and reference cases (FR-PRC-05; done, decision D-42)                                                                                               | Rule-pack signature tests; method reference cases                         |
| **5**                 | Tauri desktop shell on a Windows build runner; installers (per-user, MSI, portable); code signing; software bill of materials (NFR-08; done, decision D-24); security statement for IT approval (NFR-08; done, `docs/tracewell-security.md`); dockable panels and saved layouts (UI-06; done, decision D-27), command palette (UI-06; done, section 15), redo (UI-06; done, decision D-28), i18n/RTL (UI-09; the interface, the engines' error messages and their other texts done, decision D-29); full WCAG 2.2 AA audit (UI-05; done, decision D-26); PDF report (FR-EXP-01; done, decision D-25); Power BI and Tableau profile (FR-EXP-01; done, decision D-41); project tree by site and asset (FR-PRJ-05; done, decision D-30); charts linked to the grid and the map (FR-MAP-01, UI-05; done, decision D-31); pause and resume of long jobs (NFR-05; done, decision D-33) | R0 exit: core suite green, 10 GB benchmark met, messy-file library passes |
| **R1 (Methane)**      | Technology library with cited defaults (FR-MET-01, FR-MET-13; done, decision D-34); dataset roles and the asset, site and source hierarchy (FR-MET-02; done, decision D-35); plume attribution on the map, counted in the reconciliation (FR-MET-03; done, decision D-38); same-basis reconciliation with annualisation, non-detects and uncertainty (FR-MET-04 to FR-MET-07, FR-MET-10; its settings and per-site results done, decision D-36); reconciliation view with its gap chart and the rows behind each site (FR-MET-08; done, decision D-36); investigation log (FR-MET-09; done, decision D-37); OGMP coverage checks in a rule-pack (FR-MET-11; done, decision D-39); reconciliation report, OGMP workbook and verifier package (FR-MET-12; done, decision D-40) | Reference cases reproduced; external MRV specialist review; validation report published |
| **R2 (Production)**   | Times kept without their offset read as the local times of a time zone, with the times the clocks repeated told apart by the order of each series (done, decision D-43); production and gas days that start at a whole hour on a zone's clocks (done, decision D-44); time-weighted means, totals over time and hours with a value, each reading held until the next or joined to it by a straight line (done, decision D-45); historian exports read with their times, states and tags (done, decision D-46); built-in rule packs released side by side, with a check for the clock changes of times kept without their offset (done, decision D-47); a workbook's daily reports read as one dataset, with their report dates and without their totals rows (done, decision D-48); SCADA exports read with their Unix times and the qualities their source gave each reading, which the checks flag when bad or uncertain (done, decision D-49); operating hours for methane annualisation from the run statuses, speeds or powers of a site's equipment (done, decision D-50); gap, flatline, spike and time-zone checks (done, the rules TW-TIME-003, TW-TIME-004, TW-TIME-006 and TW-TIME-007 of the generic pack since 0.1.0); the volumes a historian's readings make compared with those accounting reported, by meter and gas day within a tolerance (done, decision D-51); Excel-ready daily and monthly reports, with totals that the workbook's own cells are added up again to check (done, decision D-52) | Time-zone reference cases from an implementation independent of both engines; real historian exports read as their engineers read them |
| **R3 (LNG)**          | Calorific value, density and Wobbe index of a gas from its composition by ISO 6976:2016, at reference temperatures chosen or taken from the conventions (done, decision D-53); the density of LNG by ISO 6578 and the energy delivered at custody transfer, with displaced vapour and engine-room gas, against the energy stated (done, decision D-54); the figures of the ship and of the shore compared for each cargo, and the difference of the energy split by the volume, the density and the calorific value (done, decision D-55); the boil-off between readings of the tanks or over each passage, per day, as a share of what the contract names, and against what is guaranteed (done, decision D-56); and what was emitted for each cargo until its delivery, by stage and for each MMBtu, with a statement of it as a PDF for each (done, decision D-57) | Published worked examples reproduced to every digit printed; sign-off of an LNG metering expert |

---

## 18. Effort estimate (slice 1)

| Milestone                | Content                                                                                                                                             | Person-days                                                 |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| M0 Walking skeleton      | Tooling, model, CSV only, six rules, edit with reason, one conversion, filter, CSV and Excel export with read-back, `.twp` save/open, one green E2E | 10–12 (included below)                                      |
| M1 Foundations           | model, io, units (about 60 cited units), geo, audit, engine-api                                                                                     | 8–10                                                        |
| M2 Formats and detection | CSV sniff, tokenizer, writer; XLSX reader with layout heuristics and writer; GeoJSON; detect                                                        | 14–18                                                       |
| M3 Core services         | table, ingest, rules (22 primitives), steps, export with read-back and package, project                                                             | 14–18                                                       |
| M4 Engine                | reducer, jobs, decisions, issue states, lineage, replay, conformance                                                                                | 8–10                                                        |
| M5 UI                    | shell, grid with editing, import preview, issues register, dialogs, export centre, properties, log and jobs                                         | 16–20                                                       |
| M6 Hardening             | E2E suite, oracles, accessibility, benchmarks, documentation                                                                                        | 8–10                                                        |
| **Total**                |                                                                                                                                                     | **68–86 person-days (about 14–17 weeks for one developer)** |

- **With parallel engineers following the build order:** about 5–7 weeks elapsed.
- **With code-generation assistance**, the writing time shrinks substantially. The owner's work does not compress: reviewing behaviour, curating real-world messy files, checking unit citations, wording rule explanations, and judging Excel and GIS output in the target tools. Plan 10–15 owner days.
- **The native engine (slice 2)** is estimated separately at 30–45 person-days to reach parity on the slice 1 scenarios.
