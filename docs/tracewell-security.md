# Tracewell security statement

This statement is for IT and security reviewers deciding whether Tracewell may be installed and
used. It describes version 0.1.0, labelled prototype, as built from this repository, and it says
plainly what is not built yet. The Software Architecture Document (`docs/tracewell-architecture.md`,
the SAD) is normative; where this statement summarises it, the section is named.

- **Product:** Tracewell Data Workbench, an offline data workbench for oil, gas and LNG data.
- **Author and owner:** Prasad (Prasad-DataAnalyst).
- **Licence:** Apache-2.0.
- **Requirement:** NFR-08 of the product specification: signed builds, a published software bill
  of materials, a visible network indicator, and this statement.

## Summary

| Question                                           | Answer                                                                                                                                               |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Does it connect to the network?                    | No. Neither engine has network code, and the browser build's Content Security Policy lets the page reach only its own origin (section 2).             |
| Does it send telemetry, crash reports or usage data? | No.                                                                                                                                                  |
| Does it check for updates or download code?        | No.                                                                                                                                                  |
| Where is data kept?                                | In memory, in the files the user saves, and in a journal of unsaved work on the same computer (section 3). Nothing leaves the computer.               |
| Is data encrypted at rest?                         | Not by Tracewell. Protect project files, journals and working folders with disk encryption and file permissions, as for any document (section 3).    |
| Does it run code from the files it opens?          | No. Data files are parsed as data, workbook formulas are never evaluated, and project files, recipes and rule-packs hold no code (section 4).         |
| Does it need administrator rights?                 | No (section 10).                                                                                                                                     |
| Are users authenticated?                           | No. Local profiles name who is working; their roles guard against slips and are not access control (section 7).                                      |
| Are the builds signed?                             | Not yet. The desktop shell, its installers and code signing are on the roadmap (section 10).                                                         |
| Is there a software bill of materials?             | Yes. Every build ships a CycloneDX 1.6 bill and the licence texts of everything it bundles (section 9).                                             |

## 1. What Tracewell is

Tracewell imports data files, checks them against declarative rules, records every decision in an
append-only audit log, and exports validated packages. It comes in two editions with the same
interface:

- **Lite edition.** A set of static files (HTML, JavaScript, CSS) served from a web origin and run
  in a browser. Its engine, written in TypeScript, runs in a Web Worker beside the page. The
  browser tests run it in Chromium.
- **Desktop edition.** The same interface with the native engine, `tracewell-engine`: one
  executable written in Rust with DuckDB linked in, which the interface's container starts as a
  separate process and speaks to over its standard input and output (SAD decision D-14). Today that
  container is the test harness; the desktop shell is not built yet (section 10).

There is no server, account, licence server or cloud service.

## 2. Network

- **No network code.** Neither engine contains an HTTP client or opens a socket. The native engine
  links eight crates directly (`duckdb`, `serde_json`, `memchr`, `sha2`, `unicode-normalization`,
  `miniz_oxide`, `regex`, and `ed25519-dalek` for verifying signatures only), none of them for
  networking. DuckDB is built with its Parquet and JSON extensions inside it, and the engine turns
  off the automatic installing and loading of extensions, and community extensions, when it starts,
  so DuckDB never downloads code nor loads an extension it finds on the computer.
- **Content Security Policy.** The production `index.html` carries:

  ```text
  default-src 'self'; script-src 'self'; style-src 'self'; worker-src 'self'; connect-src 'self';
  img-src 'self' data: blob:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'
  ```

  The page can load and request only files of its own origin, runs no inline script and no `eval`,
  embeds no plugin, and posts no form (SAD section 12).
- **Nothing remote.** No remote fonts, images, analytics, error reporting or update checks. The map
  draws its basemap from a PMTiles file the user chooses; its tiles are read from that file and never
  fetched.
- **Indicator.** The status bar shows **Offline** at all times; there is no online mode to turn on.
- **Held by the tests.** Every browser test, in both editions, routes every request the page makes
  and fails if one leaves the local origin (the offline guard in `tests/e2e/fixtures.ts`).
- **The native engine has no port.** It reads requests from its standard input and writes answers
  to its standard output. The page reaches it only through an object its container provides, which
  no page script can provide under the policy above (SAD decision D-14).

## 3. Data: what is kept where

| Where                                    | Edition | What                                                                                                                                                                                                                     | Until                                                                                                                       |
| ---------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Memory                                   | Both    | The imported data, the audit log, issues and results.                                                                                                                                                                    | The session ends.                                                                                                           |
| Files the user saves                     | Both    | Project files (`.twp`, which hold the original files in full and the audit log), export packages and recipes (`.twr`).                                                                                                 | The user deletes them; Tracewell never does.                                                                                |
| The browser's origin-private file system | Lite    | The journal of unsaved work, a folder per session: the audit log and a copy of each imported original not yet saved (SAD section 11.2). The mapping templates: header text and column settings, never values.        | A journal goes when the user recovers or discards it, or when it holds nothing unsaved. Clearing the site's data removes both. |
| The browser's local storage              | Both    | Interface preferences (theme, density, language, panel layouts) and the local profiles (names and roles).                                                                                                               | The user clears the site's data.                                                                                            |
| Recovery folder                          | Desktop | The same journal. A copy of each original the engine holds the only copy of; a file imported from the user's own disk is named by its path, not copied. By default `tracewell/recovery` in the user's state folder (`%LOCALAPPDATA%` on Windows). | As in the browser.                                                                                                          |
| Mapping templates file                   | Desktop | Header text and column settings, never values. By default `tracewell/mapping-templates.json` in the user's configuration folder (`%APPDATA%` on Windows).                                                               | The user deletes the templates.                                                                                             |
| Working folder                           | Desktop | The engine's DuckDB database, a working Parquet copy of each imported dataset, and what DuckDB spills to disk. By default a folder of its own in the system's temporary folder.                                     | The engine removes its own folder when its host closes it. After a crash the folder stays until the temporary folder is cleared. A folder the host names is the host's to remove. |
| Rule-pack policy                         | Desktop | The administrator's policy file (section 8), at the path the host passes.                                                                                                                                                | Read only, never written.                                                                                                   |

Tracewell does not encrypt any of these. A project file, a journal and a working folder hold the
data in full, so they need the same protection as the original files: disk encryption (for example
BitLocker) and folder permissions.

## 4. Files Tracewell opens

Every file is treated as untrusted data.

- **Formats.** CSV and TSV, Excel (`.xlsx`, `.xls`), JSON and JSON Lines, Parquet, GeoJSON, KML and
  KMZ, zipped Shapefiles, FlatGeobuf, GeoPackage and GeoTIFF, read by readers written for Tracewell
  or by the libraries the bill of materials names.
- **Nothing runs.** Workbook formulas are never evaluated: a formula cell holds the result its
  producer saved, and the formula itself is dropped. No file can make either engine run code.
- **XML.** Both engines expand only XML's five predefined entities and character references and
  never read a document type definition, so a workbook or a KML file cannot pull in external
  entities. A workbook part or a KML document that declares a document type is refused.
- **Bounded reading.** Archives are read within limits on what they expand to: in the browser, at
  most 10,000 entries and, by default, 2 GiB of uncompressed data in all; in the native engine, at
  most 512 MiB for any entry it expands in memory. A CSV field longer than 1,048,576 characters
  stops the import with an explanation. A GeoTIFF is read only up to 16,777,216 cells (SAD decision
  D-32). In the browser every file is parsed in the engine's worker, apart from the page, and the
  interface never evaluates file content.
- **Project files.** Opening a `.twp` checks each original file against its SHA-256 and the audit
  log's hash chain, then rebuilds the project by replaying the log. Any mismatch opens the project
  read-only with an issue that says what failed (SAD section 11).
- **Recipes and rule-packs.** A recipe (`.twr`) and a rule-pack (`.twrules`) are JSON checked
  against strict schemas. They hold rules and steps chosen from a closed set, never code.

## 5. Files Tracewell writes

- Each export package is read back and checked before it is offered (SAD section 10).
- The Excel writer never writes formulas. The CSV export can protect against spreadsheet formulas:
  with that option, text that starts with `=`, `+`, `-` or `@` gets a leading apostrophe.
  The Power BI and Tableau export adds no apostrophe, because neither program runs formulas; its
  data file is loaded through Power Query, which does not run them either.
- Every export's manifest records its source files by SHA-256, the rule-packs, steps and
  assumptions behind its values, the head of the audit log, a checksum of each file in the package,
  and the registered owner of the copy that made it.

## 6. Integrity and traceability

- The audit log is append-only: the engines have no call that changes or deletes an entry, and an
  undo is a new entry that reverses an earlier one (SAD section 9).
- Each entry carries the SHA-256 of its canonical JSON and of the entry before it, from a first
  link derived from the project's identity. A changed, removed or reordered entry breaks the chain,
  which every opening checks.
- The chain is tamper-evident, not tamper-proof. Someone who rewrites the whole log can compute a
  new chain; entries are not signed per user, because that would need a key for every user.
- Original files are identified by SHA-256 and checked whenever a project opens or is recovered.

## 7. Profiles and roles

There are no accounts and no passwords. Whoever uses the computer chooses a local profile, a name
with a role: an Analyst works on the data, a Reviewer comments, assigns issues and signs datasets
off, and a Viewer only reads (SAD decision D-18). The engines refuse what a role may not do, but the
roles guard against slips, not against people: anyone at the computer can choose any profile. The
audit log records which profile made each change. Where attribution must be firm, rely on the
operating system's accounts and on folder permissions.

## 8. Rule-packs and administrator control

- A rule-pack installs only when a publisher the administrator trusts signed it, with Ed25519 over
  the pack's canonical JSON, and the administrator's policy does not lock another version of it
  (SAD decision D-17).
- The policy file names the trusted public keys and the locked versions. The desktop engine reads
  it at each install from the path its host passes, so a changed policy applies at once; the Lite
  edition takes it when it is built. Without a policy, no rule-pack installs.
- A pack holds no code: it can change what the checks report, never run anything. The audit log
  keeps every pack a check run used.
- Publishers sign with `scripts/sign-rulepack.mjs`, which writes the private key readable by its
  owner only. No private key is kept in the repository.

## 9. Supply chain

- **Few, pinned dependencies.** The interface and the browser engine use 15 runtime packages,
  pinned to exact versions with a committed lockfile. The native engine's direct crates are pinned
  to exact versions too.
- **Licences.** `scripts/check-licences.mjs` holds every production package and crate to an
  allow-list of permissive licences; the build fails otherwise.
- **Bill of materials.** Every build writes `sbom.cdx.json`, a CycloneDX 1.6 bill naming each
  bundled component with its version, package URL, licence and checksum, and
  `third-party-licences.txt` with their licence texts in full (SAD decision D-24). The Lite bill
  lists 44 packages; the Desktop bill adds the engine and the 91 crates it links, and marks 53 crates
  used only to build it. The same lockfiles give the same bytes on any machine. Help › About
  Tracewell links to both files.
- **Nothing fetched at run time.** All code ships in the build. The native engine downloads no
  DuckDB extension, and the browser build loads nothing from another origin.
- **Open item.** DuckDB's sources bundle third-party C and C++ libraries whose notices DuckDB's
  source archive does not carry. Adding them to the Desktop licence texts is part of the Windows
  packaging step.

## 10. Installation, privileges and signing

- **Lite edition.** Static files served from a web origin, such as a local or intranet web server.
  Nothing is installed and no administrator rights are needed. The browser's own protections apply:
  the page sees only files the user chooses.
- **Native engine.** One executable that runs as the user who starts it. It installs no service,
  opens no port, needs no administrator rights, and writes only to the folders in section 3.
- **Not built yet.** The desktop shell (Tauri 2 on a Windows build runner), its installers
  (per-user, MSI and portable) and code signing are on the roadmap (SAD section 17). Until they
  exist, the signed-builds part of NFR-08 is not met. A reviewer can build from source, run the
  tests, and compare the bill of materials with the lockfiles.

## 11. How to check these statements

From the `tracewell` folder:

- `npm run build`, then read the policy in `dist/index.html`.
- `npm test` runs every stage: the offline guard in every browser test in both editions, the licence
  allow-list, the bill of materials, and the parity suite that runs the native engine as a real
  process. One of its tests closes an engine and checks that its working folder is gone.
- Run the application with outbound network access blocked: it works the same.
- `cargo tree --offline` in `crates/tracewell-engine` lists every crate the engine links.

## 12. Known limits

- Tracewell does not encrypt project files, journals or working folders.
- Profiles are not authentication, and the audit chain is tamper-evident, not tamper-proof.
- Builds are not signed yet and there is no installer.
- A journal keeps copies of imported originals until the work is saved, recovered or discarded.
- The native engine's working folder stays behind after a crash, until the temporary folder is
  cleared.
- DuckDB's bundled third-party notices are not in the Desktop licence texts yet.

## 13. Reporting a security problem

Report a suspected vulnerability privately to the owner, Prasad (Prasad-DataAnalyst), not in a
public issue. Give the version, the edition and the steps that show the problem.
