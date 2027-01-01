# Tracewell Data Workbench

Tracewell is an offline data workbench for oil, gas and LNG data. It imports messy CSV/TSV, Excel
and GeoJSON files, checks them against declarative, versioned rules, records every human decision in
an append-only audit log, and exports validated packages whose every value can be traced back to the
source file, the rule or method applied, and the decision that changed it.

- **Author and owner:** Prasad (Prasad-DataAnalyst)
- **Status:** slice 1, labelled **prototype** (see the product specification, section 6)
- **Design:** the Software Architecture Document (`docs/tracewell-architecture.md` in the repository
  root) is normative; the product specification sits next to it.

## Offline by design

Tracewell has no network code. The production build carries a strict Content Security Policy, all
fonts and icons are local, and the end-to-end suite fails any test that makes a request outside the
local origin. Data stays in memory and in the files you save.

Every build ships `sbom.cdx.json`, a CycloneDX software bill of materials naming each bundled
package with its version, licence and checksum, and `third-party-licences.txt` with their licence
texts in full. Help › About Tracewell links to both (SAD decision D-24).

For IT approval, `docs/tracewell-security.md` in the repository root sets out what Tracewell does
and does not do with the network, your data, the files it opens and the code it runs, where it keeps
what, how to check each statement, and what is not built yet, such as signed installers.

## Accessibility

Tracewell is built to WCAG 2.2 AA, and `docs/tracewell-accessibility.md` in the repository root
reports it criterion by criterion. Every command is in a menu and in the command palette, the whole
workflow works from the keyboard, View › Panels… and Panel sizes… dock and size the panels without
dragging, and the accessibility audit (`tests/e2e/a11y.spec.ts`) runs with every build in both
editions.

## Requirements

- Node.js 22.12 or later, npm 10
- For the end-to-end suite: Chromium for Playwright 1.56.1 (looked up in `PLAYWRIGHT_BROWSERS_PATH`,
  default `/opt/pw-browsers`; the suite never downloads browsers), Python 3.13 with openpyxl, and
  LibreOffice for the independent export oracles

## Commands

Run from this folder:

| Command                   | What it does                                                                           |
| ------------------------- | -------------------------------------------------------------------------------------- |
| `npm ci`                  | Install the exact pinned dependencies from `package-lock.json`                         |
| `npm test`                | The single command: hygiene, licences, typecheck, lint, native, sbom, unit, build, E2E |
| `npm run dev`             | Development server                                                                     |
| `npm run build`           | Production build into `dist/` (CSP injected)                                           |
| `npm run preview`         | Serve the build on `http://127.0.0.1:4173`                                             |
| `npm run typecheck`       | `tsc --noEmit` over the whole package                                                  |
| `npm run lint`            | ESLint with zero warnings allowed                                                      |
| `npm run format`          | Prettier check                                                                         |
| `npm run test:unit`       | Vitest: architecture, unit, property, golden and conformance tests                     |
| `npm run build:native`    | Build the native engine (Rust + DuckDB) in `crates/tracewell-engine`                   |
| `npm run test:native`     | Rust unit tests, then the native build the parity suite runs against                   |
| `npm run test:e2e`        | Playwright against the production build, with the Lite engine and the native one       |
| `npm run test:e2e:native` | Playwright with the native engine only, through the host bridge (SAD D-14)             |
| `npm run test:slow`       | The slow suites (1 M-row benchmarks) with `TW_SLOW=1`                                  |
| `npm run fixtures`        | Regenerate the messy-file library                                                      |
| `npm run check:hygiene`   | Authorship hygiene scan (forbidden names are stored only as SHA-256 hashes)            |
| `npm run check:licences`  | Licence allow-list over the shipped dependency tree                                    |
| `npm run check:sbom`      | Build and check both editions' bills of materials and licence texts (SAD D-24)         |
| `npm run sbom:desktop`    | Write the Desktop edition's bill and licence texts into `dist/`, after its build       |

`node scripts/test-all.mjs --skip-e2e` runs every stage except Playwright, and `--skip-native` leaves
out the two Rust stages, native and sbom, on a machine without Rust (the native parity suite is then
skipped and says so).
The native engine needs Rust 1.89 or later; its first build compiles DuckDB and takes about 15 minutes.
Playwright runs every test on the same production build twice: with the Lite engine in its worker,
and with the native engine, which the test harness runs as a process for each page and connects
through page bindings rather than the network. Tests tagged `@lite` need what only the Lite engine
has (a lowered memory budget) and run once. Without a
native build, the native runs are skipped and say why.

## Layout

One npm package. Each module lives in its own folder, exports only through its `index.ts`, and is
imported as `@tw/<module>` (for example `@tw/formats-csv` for `src/formats/csv`).
`tests/architecture/boundaries.test.ts` enforces the module dependency allow-list of SAD section 6.1:
no deep imports, no relative imports across module folders, no undeclared npm packages, and no path
from the user interface to engine internals.

```text
src/          model, io, units, geo, gas, engine-api, formats/{csv,xlsx,geojson}, detect, table, audit,
              ingest, rules, steps, export, project, methane, engine, ui-shell, ui-views, app
fixtures/     messy-file library, expectations, generators and the fixture loader
tests/        architecture, conformance, e2e, oracle
scripts/      test-all.mjs, check-hygiene.mjs, check-licences.mjs, sbom.mjs, sign-rulepack.mjs
licence-texts/ licence texts of the few shipped packages and crates that carry none (SAD D-24)
crates/       tracewell-engine: the native engine (Rust, DuckDB, Parquet) behind the stdio protocol
```

## Using the workbench

Start it with `npm run build && npm run preview` and open `http://127.0.0.1:4173`. On first start it
asks for your name, which is recorded with every change. Then follow the process toolbar:

1. **Import** (File › Import file…, Ctrl+I): CSV, TSV, Excel (.xlsx and Excel 97-2003 .xls),
   GeoJSON, FlatGeobuf, KML and KMZ, zipped Shapefiles, GeoPackage, GeoTIFF and Cloud Optimized
   GeoTIFF (a row per cell with data), JSON (arrays, JSON Lines or a saved API response) and
   Parquet. The preview shows what was detected, how sure Tracewell is,
   and every assumption. Reading settings and column types, units and roles can be changed there;
   each change is logged with your reason. Save a dataset's columns as a mapping template
   (Data › Mapping templates…) and later files with the same columns are read the same way.
2. **Check** (Data › Run checks, Ctrl+K): the issues register groups findings by rule and column.
3. **Review**: edit cells, accept or exclude rows, comment. Every decision needs a reason, and
   Edit › Undo last change reverts with a compensating entry rather than deleting history. Select a
   cell to see its full lineage in the Properties panel.
4. **Process** and **Extract**: unit conversions with cited factors, filters and column selection,
   all as logged, non-destructive steps.
5. **Export** (Ctrl+E): Excel, CSV, Power BI and Tableau, Parquet, GeoJSON, Shapefile, KML,
   FlatGeobuf or GeoPackage packages, or a PDF report for reading and sign-off (SAD decision D-25),
   each read back and verified before it is offered. The Power BI and Tableau package (SAD decision
   D-41) holds a CSV file in forms both programs read without guessing, a list of each column's
   type in each program, and a Power Query script that loads the file with those types.

Historian exports are read as their engineers read them (SAD decision D-46). Times written with a
month name, such as `17-Dec-26 00:00:00` in a PI System export, are dates and times; a two-digit year
is read as 1969 to 2068, as POSIX reads it, and the preview says so. The states a historian records
when a scan fails, such as `I/O Timeout`, `Shutdown` or `Bad`, are missing values in a column of
readings, and the checks report them. In a long export (Tag, Timestamp, Value), the tag is the series
key, so each tag's times are checked on their own: the times the tags share are not duplicates, and
one tag's missing hours show as its gap.

A workbook of daily reports, a sheet for each day, reads as one dataset (SAD decision D-48). The
table read on a sheet is the one with the most rows of data, not a title block above it, and the
other visible sheets whose table has the same columns are read with it, in workbook order. Each row
carries the report date read from the same cell above each table, or its sheet's name when there is
none, and a cell's lineage names its sheet. A table's last row that says it is a total and holds the
sums of the rows above it is left out, so totals are not counted twice. The preview offers both as
settings: read the sheets as one or the chosen sheet alone, and keep or leave out the totals rows.

SCADA exports are read as their engineers read them too (SAD decision D-49). Whole numbers under a
header that names a time, such as `t_stamp` or `epoch`, are Unix times when they all fall in the
years 1990 to 2099 as seconds or as milliseconds since 1970-01-01 00:00 UTC: they are read as
date-times in UTC, and the preview says which and the span they cover. The column that gives each
reading's quality is read as one: OPC DA quality codes (`192` is good) under a header that names
quality, such as `Quality` or `dataintegrity`, or OPC UA status names (`Good`,
`UncertainLastUsableValue`, `BadCommunicationError`) under one that names quality or status. The
checks then flag the readings their source marked bad, as errors, and those it marked uncertain, as
warnings, naming the qualities they found.

View › Command palette… (Ctrl+Shift+P) finds any command by a few letters of its menu or name and
runs it from the keyboard; a command that cannot run now is listed and marked, never hidden.

Edit › Undo last change… (Ctrl+Z) records a revert with a reason, and Edit › Redo last undone
change… (Ctrl+Y) makes the undone change again as a new entry, until the project is changed
another way (SAD decision D-28).

Help › Calculation methods… lists every method Tracewell computes a figure with (SAD decision D-42):
unit conversion, the coordinate methods, the reading of local times, calculated columns, resampling,
production days and time-weighted aggregates, the time-series checks, the health score and the
methane reconciliation's statistics and distances. Each method gives its formula, its sources, the
range it applies to and how accurate it is there, and where it is used. It also gives its reference
cases: an input, the result its source expects and the tolerance allowed. Both engines run every
case in their tests, so a method that drifts from its register fails the build. The register's
version and the SHA-256 of its file are shown.

View › Language… chooses the interface's language. English is the only translation so far; two
pseudo-languages check that every message is translated (accented, in brackets) and that the
window mirrors for a right-to-left language (SAD decision D-29). An engine's error message and fix
are translated too, with their values (a file name, a value typed, a column) as the engine wrote
them, and so are a job's phase, a cell's source location, why a map or an export is refused, an
issue's title, message, explanation and source from the built-in rule packs, a step's
description, a recipe's plan and why a unit conversion is refused. The audit log and exported
files stay in English, and so does an engine's evidence, such as how a column's unit was detected.

The Project, Properties, Issues, Log and Jobs panels can be docked left, right or below the views, or
hidden, with View › Panels… or the button at the end of a dock; View › Layouts… saves the arrangement
under a name and brings it back (SAD decision D-27).

The Jobs panel shows each import, check run, step, export, save and opening with its progress, and
Cancel stops one. An import, a check run, an export, a save or an opening can also be paused and
resumed: it stops at the next place it reports progress, before it changes anything, and goes on
from there. While a job is paused nothing else can change the project, so resume or cancel it first
(SAD decision D-33).

Methane › Technology library… lists the methane measurement technologies a project works with
(SAD decision D-34): continuous point sensors, aerial LiDAR and two kinds of satellite imager to
start with, each with a detection threshold in kg/h, a quantification uncertainty where one was
published, whether it counts as a site-level measurement, and the blinded tests the values come
from. Satellites are not site-level measurements unless you set them so. An Analyst can change a
value, add a technology with its reference, or remove one, each with a reason; the library's file
is kept as released, and its version and SHA-256 are shown.

Methane › Dataset role… says what a dataset is to a methane reconciliation (SAD decision D-35): an
inventory of emission sources, the locations of sites, assets and sources, measurements from a
technology of the library, or operating data, and which of its columns each part of the role reads:
the site, asset and source, the emission rate and its uncertainty, the time, the hours each site
operated and, for measurements, the direction the wind blew from, in degrees. The dialog offers only
the columns that fit a part, such as numbers in kg/h or t/d for a rate (an inventory's rate can also
be a mass emitted over the period, in t or kg). A part can read a column a step made, such as the
site a join found for each tag; the step then stays for as long as the role names its column.

Operating data give each site's hours in a column, or the readings that say when its equipment ran
(SAD decision D-50): the run status of each compressor, as a historian keeps it, or a number such as
its speed or its power. The dialog lists the statuses in the column with their rows and asks what
each means, running, not running or not known, with the common ones filled in; a number is held to a
threshold. A reading holds until the next one of the same equipment, so a status written only when it
changes counts for as long as it lasted, and a site operates while any of its equipment runs. Time
the readings say nothing about, such as a lost link or the months after the last one, is shown as not
known and does not count as operating.

Methane › Sites and sources then shows the hierarchy those rows make and flags where the datasets
disagree: names left empty, a source under two assets, names that differ only in letter case or
spacing, a site the inventory lacks, an inventory source with no location. Each conflict links to
its rows in the grid, and a correction there shows at once.

Methane › Reconciliation settings… records how the project's reconciliation is run (SAD decision
D-36): the period, as whole days in UTC, the uncertainty of an inventory rate whose row states none,
and the number and seed of the Monte Carlo draws that give each result its range. The settings are
saved in the project with a reason, so the same project gives the same ranges in either edition. A
new project is offered the last whole calendar year.

Methane › Reconcile then sets each site's inventory beside its site-level measurements over the
period (SAD decision D-36), each a value with its 95% range, with the gap between them, their ratio
and whether the gap's range includes zero. A non-detect counts as half its technology's detection
threshold, never zero; a site's visits count for the share of the period it operated when operating
data say so; and the measured rate is also shown with non-detects at zero and at the threshold, and
as if the site had operated all the period. A gap chart ranks the compared sites by gap: the
inventory and the measured rate side by side on one scale, the gap on its own, each with its 95%
range, and Up and Down read each site's values out. Pick a site, in the table or the chart, to see the
rows behind it: its inventory sources, its visits and the rates each adds up, its operating hours,
how long each piece of its equipment ran, and the rows left out and why, each row a click away in its
dataset. Satellite detections are counted beside a site, not reconciled. The view says what was made
of each dataset's rows, and which rows were left out and why. Reconciling records nothing, so every
profile may, and a later change to the project is marked until it is run again.

Each site whose gap's range lies above or below zero, that emits but is not in the inventory, or
that screening detected, calls for an investigation (SAD decision D-37). The Reconciliation tab
lists them and says how many are explained. An Analyst records what each investigation found: its
cause, the finding in their words, and the rate it adds to the site's inventory, or takes away, with
that rate's uncertainty. The investigations are saved in the project with a reason, and each change
is logged. The next reconciliation shows every investigated site, and the totals, both as the
register has them and after the adjustments, so the difference is what the investigations explain.

Below the investigations, the Reconciliation tab checks the sites against what OGMP 2.0 expects of
their coverage (SAD decision D-39), by the rules of a built-in rule-pack that cites the OGMP
guidance on uncertainty and reconciliation: whether enough of the inventory's sites were measured to
reach the least share its sampling matrix gives, whether a site whose gap's range lies above or
below zero was measured on more than one visit, whether a site measured only by non-detects was
measured by a technology sensitive enough to test its inventory, and whether a site was detected by
screening alone. An installed rule-pack can add coverage rules of its own, asking for a larger share
or more visits. A finding about a site shows that site's rows.

Export report, on the Reconciliation tab, delivers the reconciliation as a PDF report in a validated
package (SAD decision D-40). The export reconciles the project again from its rows, so the report
says what the project gives when it is made. The report gives the totals and each site with their
95% ranges, the investigations and the sites still to investigate, the coverage findings, the
datasets with the rows left out and why, the technologies and the decisions behind the result. The
package adds a README that lists the open warnings, a manifest with the SHA-256 of the
reconciliation, the source files and the technologies, the audit log and a checksum of each file.
As with every export, the report is read back line by line and the package is opened again and
checked before it is offered. Only an Analyst may export.

Export workbook, beside it, delivers the same reconciliation as an OGMP 2.0 workbook in the same
kind of package: the values a Level 5 report draws on, at full precision, with numbers stored as
numbers and each column's unit in its header, ready to copy into the year's OGMP 2.0 template. Its
sheets give the summary and totals, each site with its 95% ranges and investigation, each visit the
reconciliation counted with its day and rate, the investigations, the coverage findings with each
rule-pack's SHA-256, the datasets with their source files' SHA-256 and the rows left out, the
technologies and the decisions behind the result. Every cell of the workbook is read back and
compared with the value written before the package is offered.

Export verifier package delivers what a verifier needs to check the reconciliation without
Tracewell: the report and the workbook; the reconciliation and the project's technologies as
canonical JSON, whose SHA-256 the manifest, the report and the workbook give; for each dataset the
reconciliation read, a CSV file of every row in the order it was read, with what the reconciliation
made of it (counted, for which site, day and source, with the rate and uncertainty used; left out,
and why; or not used, and why the dataset could not be used), then the row's own columns; and each
dataset's source file, byte for byte, in a folder named after its SHA-256. Every file is read back
before the package is offered, and each source file is checked against the name of its folder.

Methane › Attribution settings… records how measurements that name no site, such as plumes an
aircraft or a satellite detected, are to be attributed to the equipment near them (SAD decision
D-38): the radius within which a site, asset or source is a candidate, the near distance within
which it counts whatever the wind, and how far either side of the direction the wind blew from a
farther candidate may lie. The settings are saved in the project with a reason; a new project is
offered 200 m, 50 m and 45°.

With them, Methane › Attribute attributes each such measurement by its position. Every site, asset
or source that a locations dataset places within the radius is a candidate, measured to its nearest
point: a point, a pipeline's nearest stretch, or 0 m inside a pad's boundary. A candidate counts
within the near distance whatever the wind, and beyond it when it lies upwind, within the tolerance
of the direction the wind blew from, or when the row gives no wind. A measurement whose counted
candidates are all at one site is attributed to that site, and to the asset or source they share;
one whose counted candidates are at two or more sites is flagged as ambiguous, never given to the
nearest. Attributing records nothing, so every profile may, and both engines give the same answer to
the bit.

The Attribution tab draws the equipment and the measurements on a map, each measurement marked by
what became of it, with a line to each candidate: solid when it counts, dashed when the wind rules it
out. The list below it holds the same measurements by status, a hundred at a time. Pick one, on the
map or in the list, to see its candidates: how far each is, its bearing, how far it lies off the wind
and whether it counts, while the map draws the radius, the near distance and the sector upwind of
it. A later change to the project is marked until it is attributed again.

Methane › Reconcile counts a measurement attributed to a site at that site, as if its row had named
it, and the source too when it was attributed to one; one that is ambiguous, unattributed or has no
position is left out, and the view says so. A site's rows say which of them were attributed by their
positions. Without attribution settings, measurements that name no site are left out, and the view
says the settings would attribute them.

Data › Recipes… saves a dataset's checks, steps and export profile as a `.twr` recipe, which holds no
data and can be shared. Run it on next month's file and the issues register shows only what is new
or changed since the recipe was saved.

Each person works under a local profile with a role (SAD decision D-18): an Analyst works on the
data; a Reviewer reads a project, comments on issues, assigns them and signs datasets off
(Review › Sign off dataset…); a Viewer only reads. File › Switch profile… changes who is working,
and the audit log records each change under the profile that made it. A sign-off stamp shows
whether the dataset changed after it, and an export states the latest one.

Review › Compare… sets two datasets, two stages of one dataset or two periods side by side (SAD
decision D-19): rows match by key columns, as the same rows or by position, or as totals per key,
and each difference says why where the project knows (an edit and its reason, the output's filters,
a period). Comparing records nothing, so every profile may.

It also compares chosen values within a tolerance, such as the volumes a historian's readings make
per gas day with the volumes accounting reported (SAD decision D-51). Resample the flow with its
total over time first, so that volumes stand against volumes, and add the hours with a value. The
two sides may name their columns differently: pair the meters, the days and the values, and give
what is allowed as a percentage of the right's value, an amount or both. The left is converted to
the right's unit. The answer says how many values agree, and gives the totals of both sides, their
difference and its percentage, for all rows, by meter and by day. A difference says when the
historian has a value for only part of the day. When the two sides agree clearly better with the
days moved by one, the summary says so: one of them may name each day by the date it ends on.

And it says where a difference comes from (SAD decision D-55), such as that between an LNG cargo's
energy as the ship and as the terminal measured it. Put the figures to check, such as the ship's, on
the left. When both registers have a volume, a density, a calorific value and an energy, the form
pairs them, whatever each names them, and splits the difference of the energy by the other three:
how much of it each makes, and how much lies beyond them, such as displaced gas that one side left
in or an energy in another unit. Add the ship as a key to see it for each ship, because one that
measures a little less every time need not show in the total. The tab keeps its form and its figures
while you correct a slip in the grid, and then asks you to compare again. Energies or calorific
values known to be at two combustion reference temperatures are refused. It is an independent check,
not a custody-transfer system, and an LNG metering expert has not reviewed the method yet.

Reports › Daily or monthly report… makes the report a production engineer sends on (SAD decision
D-52): what each well came to on a day, the change from the day before and the month to date, or a
whole month. It reads a dataset with one row for each well and day, so resample readings by the day
first. Say how each value adds up: amounts and rates to a total, a pressure to its mean, a tank's
stock to its last value. A rate adds up over the days as the amount it makes, in the hours that have
a value. Nothing missing is filled in. The notes name each day without a row or a value, each value
for only part of its day, and each one changed by hand with its entry in the log. Export writes an
Excel workbook of plain sheets: units in the headers, no merged cells, no formulas and totals on the
Summary alone. The cells of the finished file are added up again and must come to those totals
before the package is offered.

Data › Local time… reads a column of times kept as the plant's clocks showed them, with no offset
from UTC, as historians and daily reports often keep them (SAD decision D-43). It replaces them with
the instants they were. Choose the time zone by country from the IANA Time Zone Database (release
2026e, which both engines carry), or a fixed offset such as UTC+05:30. In the hour the clocks went
back each time happened twice: within a series (the rows of one tag or well, in their order), a time
before one already read starts the second hour. A time the clocks jumped over never happened, so it
is refused with its row and the fix. The log keeps the zone, the database's release and its SHA-256.

Data › Calculate column… adds a column worked out from number columns and numbers with + − × ÷,
one operation after another (SAD decision D-21), such as a gas-oil ratio or net oil. Its unit
follows from the units it reads: values in two units are not added until one is converted, the
difference of two pressures or temperatures is in the difference unit, and absolute and gauge
pressures are never combined. The checks see the new column, so a negative rate is flagged.

Data › Gas properties… calculates what a gas is billed and accepted by from its composition, by ISO
6976:2016 (SAD decision D-53): the calorific value by volume, by mass and by mole, gross and net,
the density and the Wobbe index. Give each column of the composition its component. The form
proposes those the headers name and leaves C6+ to you, because what stands for it is for you or your
contract to say. The reference temperatures of combustion and metering are chosen or come from the
conventions, never assumed, and the names of the new columns state them. A row whose shares do not
add up to 100 % within 1 mol%, such as an analysis with a peak lost, gets no properties, and the
form says which rows and why. It is an independent check, not a custody-transfer system. Its data
were read from published transcriptions of the standard, and an LNG metering expert has not
reviewed it yet, so compare them with your own copy of the standard before you rely on them.

Data › LNG energy… recalculates the energy of each LNG cargo in a register, by the general formula of
the GIIGNL custody-transfer handbook (SAD decision D-54): volume × density × calorific value, less
the gas that takes the place of the LNG, and with the gas the ship's engine room burned meanwhile
added when loading and taken off when unloading. The density follows ISO 6578 and the calorific
value ISO 6976, both from the composition, or both are read from columns. The form asks for what the
contract settles, such as the reference temperatures and what the displaced gas is taken as, and
never assumes it. Beside the energy it gives how far the stated energy, density and calorific value
are from the calculated ones, so a cargo billed at the density of the day it was loaded, or in MWh
under a header of MMBtu, stands out. A cargo that lacks a value, or whose LNG is outside the limits of
the density method, gets no energy, and the form says which and why. It is an independent check, not
a custody-transfer system. ISO 6578 was read only in its public previews and in what the handbook and
the method's own report quote, and an LNG metering expert has not reviewed the method yet.

Data › Boil-off… works out how much LNG a ship or a storage tank loses, from one reading of its
tanks to the next or over each passage (SAD decision D-56): in all, per day, and per day as a share
of the tanks' capacity or of the cargo. The form proposes the columns that the headers of a noon
report name. It asks what the rate is a share of, because charters differ. It compares the boil-off
with what is guaranteed, in proportion to the time on hire, and adds it up from the first reading of
each voyage. The time is the one that passed, by UTC or by the hours that a report states, since a
ship's clocks are moved as it sails. No missing reading is filled in. Rows that look like a slip are
named: more LNG than before with nothing put in, a report sent twice, or one that is missing.
Volumes are not corrected for the temperature of the LNG, which takes about 0.3 % more room for each
degree that it warms. It is an independent check, not a custody-transfer system, and an LNG metering
expert has not reviewed the method yet.

Data › Emissions of LNG cargoes… adds up what was emitted for each cargo until it was delivered (SAD
decision D-57): in the fields, in the pipeline, in the plant, and by the ship on its way to fetch the
cargo and to deliver it, in t of CO₂ equivalent and for each MMBtu delivered. What the ship burned is
counted by the factors of Regulation (EU) 2015/757 or of the IMO's guidelines of 2024, with the share
of the LNG that leaves its engines unburned. What the stages before it emitted is read as they state
it. A figure for the energy that left a stage is carried to the energy delivered, because such
figures do not simply add up. The form asks for what no header says, such as the kind of engine and
the warming potentials to go by. A cargo that lacks a value gets no total, and the form says why.

Reports › Emissions statements of LNG cargoes… makes a PDF for each cargo, to send to its buyer: it
holds nothing of the other cargoes. It says what was emitted stage by stage and source by source,
where each figure comes from, which factors it follows, what is not included, and which values were
changed by hand. It states what the figures given to it come to. That is not a verification, and no
expert in LNG emissions has reviewed the method yet.

Data › Join columns… adds columns of another dataset's output by key columns (SAD decision D-22),
such as each well's operator from a well list beside daily production. Each row takes the values
of the one row there whose keys equal its own, or none, and the preview counts the rows that find
no match; a key the other dataset holds twice is refused, so no row is ever doubled. The join keeps
the other dataset as it was when the step was recorded, so the project replays to the same data.

Data › Resample… turns the output into one row per period of each series (SAD decision D-20): by
the hour, day, week (from Monday), month, quarter or year in UTC, with the sum, mean, minimum,
maximum, first, last or count of each value you choose. Empty periods between a series' first and
last are listed with no values and marked in a Gap column, or left out; none is ever filled in. A
sum of a rate is refused, since it is not an amount. The resample is the last step, and exports
take its periods.

Days can be production or gas days instead (SAD decision D-44). Choose the hour each day starts
at and the clocks it is counted on: UTC, a time zone (such as Europe/Berlin for the EU gas day at
06:00, or America/Chicago for 09:00 Central Clock Time), or a fixed offset. A day is named by the
date it starts on and lasts until the next one starts, so the night the clocks change it has 23 or
25 hours. Weeks, months, quarters and years are made of those days. Hours stay in UTC.

Readings taken at irregular times, as historians, SCADA systems and meters record them, can be
weighed by time instead (SAD decision D-45). The time-weighted mean weighs each reading by the time
it holds for in a period. The total over time turns a rate into its amount, such as barrels from
bbl/d. The hours with a value show how much of each period the readings cover. Choose how values go
between readings: each holds until the next (step), or runs in a straight line to it (linear). A
reading's time is split where periods meet, so a production day of 25 hours weighs 25 hours. The
last reading of a series holds for no time, and a reading with no value leaves its time without
one. A date's value holds for its day. A period without rows stays marked as a gap, even when a
reading held across it gives it time-weighted values.

View › Chart draws number columns of the working data or the output against a date, a date-time or
a number column, one panel per column on one shared axis (SAD decision D-31). A long series is drawn
from each pixel column's first, last, least and greatest values, so every peak and dip shows, and a
missing value breaks the line. Click a point, or move the cursor with the arrow keys and press
Enter, to select its row in the grid; a row selected anywhere is marked on every panel. Drag across
a panel, zoom with the buttons or with + and −, or type the From and To ends to narrow the range;
Filter to range… keeps those rows as a filter step with a reason.

File › Conventions… records the conventions the project works to: the reference conditions of
standard volumes, the energy unit, the combustion and metering reference temperatures and a stated
tonne-to-energy factor, each chosen or left unset, never assumed. It also keeps contracts, each with
its own conventions; Data › Contract… places a dataset under one (SAD decision D-23), and the status
bar and exports then state the contract's conventions. A rule-pack that states conventions runs only
on data that works to them, and a calculation that mixes standard conditions is refused.

Data › Site and asset… places a dataset at a site and, within it, at an asset such as a well, a
meter or an LNG train (SAD decision D-30). The project tree then groups the datasets by site and
asset, sorted by name for the interface's language; a dataset at no site stays directly under
Datasets. Placing changes no value or check; it is recorded with a reason, and the project file
keeps it.

Data › Install rule-pack… installs a signed `.twrules` rule-pack whose rules then run with the
built-in checks. A file installs only when its publisher's key is in the administrator's policy
file, and the policy can lock a pack to one version (SAD decision D-17); without a policy, nothing
installs. The desktop engine reads the policy from `--policy <file>` at each install; the Lite
edition takes its text from `VITE_RULEPACK_POLICY` when it is built. Publishers make a key with
`node scripts/sign-rulepack.mjs keygen --out <key.pem>` and sign a pack with
`node scripts/sign-rulepack.mjs sign <pack.json> --key <key.pem> --publisher <name> --out <pack.twrules>`.
The project records each pack it installs, so it opens with the same rules anywhere.

The built-in rule-packs are released side by side, and a project keeps the releases it was made
with, so its checks report the same issues on any later version of Tracewell (SAD decision D-47).
The status bar names them and says when a later release exists; Data › Update built-in rule-packs…
moves the project to the latest releases, with a reason the log keeps, and the next check run uses
them. Release 0.2.0 of the generic pack adds a check for clock changes: in date-times written
without a time zone, a log kept in local clock time skips an hour when its clocks go forward and
repeats one when they go back, and the check flags the readings after each such step, naming the
offsets of the change. Release 0.3.0 adds the checks of the readings a quality column marks bad or
uncertain (SAD decision D-49).

Save the project (Ctrl+S) as a `.twp` file. Opening it (Ctrl+O) verifies every checksum and the audit
chain and rebuilds the data from the original files; if anything fails, the project opens read-only.
Work is also journalled in the browser after every change: if the page closes before you save, the
next start offers to recover it exactly as it was.

## Translating Tracewell

Messages are written in English in the code. The interface passes them through `t()` (or marks
them with `msg()` where they are defined), and the engines write their errors with `tx`
(`` tx`…` `` in the TypeScript engine, `tx!(…)` in the native one), so an error carries its
template, with its values numbered `{0}`, `{1}`, as well as its English text. A value can itself be
a message written with `tx`, translated before it fills its place. To translate:

1. Run `npm run i18n:template`, which writes every message to `src/ui-shell/locales/template.json`,
   the built-in rule packs' titles, messages, explanations and sources included.
2. Copy it to a file for the language, such as `src/ui-shell/locales/fr.json`, and fill in each
   translation. Keep the placeholders (`{name}`, `{0}`, `{count, plural, one {…} other {…}}`) and the
   marks of a sentence's parts (`<b>…</b>`) as they are; leave a message empty to show it in English.
3. Add the language to `LOCALES` in `src/ui-shell/i18n.ts`: its tag, its name in its own language,
   its direction (`ltr` or `rtl`), the locale its numbers follow, and `messages` imported from its
   file.

`npm test` checks that every translation keeps its English's placeholders and that no message is
left over from an older version. The interface, the engines' error messages, job phases, cell
locations, the reasons a map or an export is refused, issues' texts, steps' descriptions and
recipes' plans, and the reasons a unit conversion is refused are translated. What an engine gives
as evidence (how a column's type or unit was detected, a reader's notes, an export's read-back
checks) shows in English.

## Measured performance (slice 1)

Recorded by `npm run test:slow` in the build container (headless Chromium, Lite edition):

| Measure                                     | Result |
| ------------------------------------------- | ------ |
| Preview of a 1,000,000-row CSV (5 columns)  | 0.4 s  |
| Full import of the same file                | 7.0 s  |
| Data grid page fetch at the end of the file | 0.09 s |

Each run writes its figures to `test-results/benchmarks.json`.

The native engine imports, checks and exports a 10 GB CSV (124 million rows) in 14 minutes on four
cores, within a memory budget of half the machine's RAM: import 2.6 minutes, checks 6.4 minutes,
Parquet export 5.3 minutes. It saves that project as one 11.7 GB `.twp` file in 6 minutes, and a
new engine process opens it again in 3.3 minutes from the saved working data and check results,
without importing or checking again. Set-up, memory and disk figures, and the commands to reproduce
the runs, are in [docs/benchmarks.md](../docs/benchmarks.md).

## Determinism and traceability

The engine never reads the wall clock or a random source directly; both are injected. Nor does it
depend on the machine's time zone or locale. Lint rules enforce both, and they also keep Node-only
globals out of code that runs in the browser. The same inputs, steps and rule-packs give
byte-identical outputs.

The audit log is a SHA-256 hash chain. It is **tamper-evident, not tamper-proof**: an edited entry
breaks the chain and is reported, but someone who rewrites the whole chain can recompute it. Signed
chains need key management and are planned together with signed rule-packs.

## Licence

Apache License 2.0 (see `LICENSE` and `NOTICE`). The product specification records this choice as
provisional until the dependency review is complete.

Copyright 2026 Prasad (Prasad-DataAnalyst).
