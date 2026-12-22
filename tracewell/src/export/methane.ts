/**
 * The outputs of a project's methane reconciliation (FR-MET-12, SAD decision D-40), delivered as
 * a dataset's export is (section 10.2): written, read back, packaged with a README, the manifest,
 * the audit log and checksums, re-opened and verified, and offered only when every check passes.
 * The native engine builds the same package (crates/tracewell-engine/src/methane_export.rs).
 */
import { checksumsFile, readZip, sha256Hex, writeZip, type ZipEntryInput } from '@tw/io';
import {
  EngineError,
  canonicalJson,
  canonicalNumber,
  phaseFields,
  schemas,
  tx,
  type JobProgress,
  type JsonValue,
  type MethaneExportManifest,
  type MethaneExportResult,
  type Msg,
  type ValidationCheck,
} from '@tw/model';
import { layoutReport } from '@tw/formats-pdf';
import { readBack } from './readback';
import {
  TRIGGER_TEXT,
  methaneFacts,
  methaneReportChecksums,
  methaneReportDoc,
  methaneSources,
  openWarningsText,
  plural,
  type MethaneExportInput,
  type MethaneFacts,
} from './methane-report';
import { COUNTED_AS_TEXT, methaneRowsFiles } from './methane-rows';
import { METHANE_WORKBOOK_FILE, methaneWorkbook, methaneWorkbookSheets } from './methane-workbook';
import { DEFAULT_WRITERS, type ExportWriters } from './writers';
import { safeBase } from './names';

/** The report's file in the package. */
export const METHANE_REPORT_FILE = 'reconciliation.pdf';
/** The verifier package's canonical JSON of the reconciliation and of the project's technologies. */
export const METHANE_RECONCILIATION_FILE = 'reconciliation.json';
export const METHANE_TECHNOLOGIES_FILE = 'technologies.json';

const encoder = new TextEncoder();

function cancelled(): EngineError {
  return new EngineError('CANCELLED', tx`The export was cancelled.`, tx`Start the export again when you are ready.`);
}

/** README.txt of a methane output's package: what it holds, the open warnings, and how to verify it. */
export function renderMethaneReadme(m: MethaneExportManifest, input: MethaneExportInput, facts: MethaneFacts): string {
  const r = input.reconciliation;
  const s = m.reconciliation.settings;
  const passed = m.validation.checks.filter((c) => c.ok).length;
  const findings = r.coverage.checks.flatMap((c) => [
    // A pack's message names the site it is about, as the built-in pack's do; one that does not is
    // given it.
    ...c.findings.map(
      (f) =>
        `  ${c.ruleId} ${c.severity}: ${f.site === null || f.message.includes(f.site) ? f.message : `${f.site}: ${f.message}`}`,
    ),
    ...(c.findingCount > c.findings.length
      ? [
          `  ${c.ruleId} ${c.severity}: ${plural(c.findingCount - c.findings.length, 'more finding is', 'more findings are')} not listed`,
        ]
      : []),
  ]);
  const unused = r.datasets.flatMap((d) =>
    d.problem === null ? [] : [`  ${d.name} (${d.datasetId}) is not used: ${d.problem}`],
  );
  const sites = facts.uninvestigated.map(
    (u) => `  ${u.site} calls for an investigation and has none: ${u.triggers.map((t) => TRIGGER_TEXT[t]).join('; ')}`,
  );
  const verifier = m.output === 'verifier-package';
  const lines = [
    `Tracewell methane export: ${m.output}`,
    `Project: ${m.project.name} (${m.project.id})`,
    `Export ID: ${m.exportId}`,
    `Created: ${m.createdAt} by Tracewell ${m.appVersion} (owner: ${m.owner})`,
    '',
    'RECONCILIATION',
    `  Period: ${s.from} to ${s.to}, ${canonicalNumber(m.reconciliation.periodHours)} hours`,
    `  Draws: ${canonicalNumber(s.iterations)} per rate from the seed ${canonicalNumber(s.seed)}, ${canonicalNumber(m.reconciliation.draws)} in all`,
    `  Default inventory uncertainty: ±${canonicalNumber(s.inventoryUncertainty)}% at 95% confidence`,
    `  Sites: ${m.reconciliation.sites}, of which ${m.reconciliation.compared} compared`,
    `  Investigations: ${m.reconciliation.investigations}`,
    `  SHA-256 of its canonical JSON: ${m.reconciliation.sha256}`,
    '',
    'FILES',
    ...m.files.filter((f) => f.role !== 'readme').map((f) => `  ${f.path}  ${f.size} bytes  SHA-256 ${f.sha256}`),
    '',
    `DATASETS (${m.datasets.length})`,
    ...(m.datasets.length === 0
      ? ['  none']
      : m.datasets.map(
          (d) =>
            `  ${d.name} (${d.id}): ${d.kind}${d.technology === null ? '' : `, technology ${d.technology}`}, used as ${d.use}, ` +
            `${plural(d.rows, 'row', 'rows')}, ${d.counted} counted`,
        )),
    '',
    `SOURCES (${methaneSources(m.datasets).length})`,
    ...(methaneSources(m.datasets).length === 0
      ? ['  none']
      : methaneSources(m.datasets).map((f) => `  ${f.name}  ${f.size} bytes  SHA-256 ${f.fileId}`)),
    '',
    ...(verifier ? [...ROWS_README, ''] : []),
    'TECHNOLOGIES',
    `  ${m.technologies.count} in the project's library, SHA-256 of their canonical JSON ${m.technologies.sha256}`,
    `  Built-in library ${m.technologies.library.version}, SHA-256 ${m.technologies.library.sha256}`,
    '',
    `RULE PACKS (${m.rulePacks.length})`,
    ...(m.rulePacks.length === 0 ? ['  none'] : m.rulePacks.map((p) => `  ${p.id} ${p.version}  SHA-256 ${p.sha256}`)),
    '',
    'OPEN WARNINGS',
    `  ${openWarningsText(m.openWarnings)}`,
    ...findings,
    ...unused,
    ...sites,
    '',
    'VALIDATION',
    `  ${m.validation.ok ? 'Passed' : 'FAILED'}: ${passed} of ${m.validation.checks.length} read-back checks passed before the package was assembled.`,
    ...m.validation.checks.map(
      (c) => `  [${c.ok ? 'ok' : 'FAILED'}] ${c.id}${c.file === undefined ? '' : ` ${c.file}`}: ${c.detail}`,
    ),
    '',
    'HOW TO VERIFY',
    '  1. Extract the package into an empty folder.',
    '  2. Run:  sha256sum -c CHECKSUMS.sha256   (every line must end in OK)',
    "  3. manifest.json records the SHA-256 of the reconciliation's canonical JSON, of each dataset's source file",
    "     and of the technologies; audit.jsonl holds the project's full history, each entry linked to the one",
    '     before it by its SHA-256 hash.',
    ...(verifier
      ? [
          `  4. ${METHANE_RECONCILIATION_FILE} and ${METHANE_TECHNOLOGIES_FILE} are that canonical JSON: their SHA-256 is the one`,
          '     the manifest, the report and the workbook give.',
          '  5. originals/ holds each source file byte for byte, in a folder named after its SHA-256.',
        ]
      : []),
    '',
  ];
  return lines.join('\n');
}

/** What the verifier package's README says of its rows files. */
const ROWS_README = [
  'ROWS',
  "  Each file in rows/ holds every row of a dataset's working stage, in the order the reconciliation",
  "  read them: what the reconciliation made of the row, then the row's own columns.",
  "    Row ID                the row's ID in the project",
  '    Outcome               counted; left out; or not used, when the dataset could not be used',
  '    For site              the site it counted for, or was left out of',
  `    Counted as            ${Object.values(COUNTED_AS_TEXT).join(', ')}`,
  "    On day                the UTC day it counted on; a run signal's reading, the day it was taken",
  "    For source            the inventory's source, or the source a measurement by source is grouped by",
  "    Rate read [kg/h]      the rate read, in kg/h; a non-detect's is its technology's detection",
  '                          threshold, which the reconciliation counts at half',
  '    Hours read [h]        in place of the rate for operating data: the operating hours read, or for a',
  "                          run signal's reading the hours of the period it holds for",
  '    Uncertainty used [%]  the 95% uncertainty drawn for the rate',
  '    Why                   why it was left out, what was assumed of it, or why its dataset is not used',
  '  Rows excluded in the project are not among them: audit.jsonl records each exclusion and why.',
  '  Text that a spreadsheet would run as a formula starts with an apostrophe.',
];

/** Whose checksums the report names (RB-PDF-CONTENT). */
const METHANE_CHECKSUMS =
  "the reconciliation's, the technologies', the built-in library's, the rule packs' and the source files'";

/**
 * A file of the output as written, with how to read it back: by the layout, the sheets, the JSON
 * or the rows written. A source file is copied as it is, stored rather than compressed, and is
 * checked in the package (RB-PKG-CONTENTS).
 */
interface Written {
  file: string;
  role: MethaneExportManifest['files'][number]['role'];
  bytes: Uint8Array;
  store?: true;
  read(bytes: Uint8Array, file: string): ValidationCheck[];
}

function writeReport(input: MethaneExportInput, facts: MethaneFacts, writers: ExportWriters): Written {
  const layout = layoutReport(methaneReportDoc(input, facts));
  const checksums = methaneReportChecksums(input, facts);
  return {
    file: METHANE_REPORT_FILE,
    role: 'report',
    bytes: writers.pdf(layout),
    read: (bytes, file) => readBack.pdf(bytes, file, { layout, checksums, named: METHANE_CHECKSUMS }),
  };
}

function writeWorkbook(input: MethaneExportInput, facts: MethaneFacts, writers: ExportWriters): Written {
  const sheets = methaneWorkbookSheets(input, facts);
  return {
    file: METHANE_WORKBOOK_FILE,
    role: 'workbook',
    bytes: writers.xlsx(methaneWorkbook(input, sheets)),
    read: (bytes, file) => readBack.workbook(bytes, file, sheets),
  };
}

/** A JSON file of the verifier package: the canonical JSON of `json`, whose SHA-256 is `sha256`. */
function writeJson(file: string, role: Written['role'], json: JsonValue, sha256: string): Written {
  return {
    file,
    role,
    bytes: encoder.encode(canonicalJson(json)),
    read: (bytes, name) => readBack.json(bytes, name, { json, sha256 }),
  };
}

/** The files of the output asked for, in the order the manifest lists them. */
function writeOutput(input: MethaneExportInput, facts: MethaneFacts, writers: ExportWriters): Written[] {
  if (input.output === 'reconciliation-report') return [writeReport(input, facts, writers)];
  if (input.output === 'ogmp-workbook') return [writeWorkbook(input, facts, writers)];
  const evidence = input.evidence;
  if (evidence === null) {
    throw new EngineError(
      'INTERNAL',
      tx`The verifier package was asked for without the rows behind it.`,
      tx`Report this problem; the export was not written.`,
    );
  }
  const r = input.reconciliation;
  const rows = methaneRowsFiles(r.datasets, evidence.rows).map((f): Written => ({
    file: f.path,
    role: 'rows',
    bytes: writers.csv(f.header, f.rows()),
    read: (bytes, file) => readBack.csv(bytes, f.shape, file, { neutralized: true }),
  }));
  const originals = methaneSources(input.datasets).flatMap((source): Written[] => {
    const original = evidence.originals.get(source.fileId);
    return original === undefined
      ? []
      : [{ file: original.path, role: 'original', bytes: original.bytes, store: true, read: () => [] }];
  });
  return [
    writeReport(input, facts, writers),
    writeWorkbook(input, facts, writers),
    writeJson(METHANE_RECONCILIATION_FILE, 'reconciliation', r as unknown as JsonValue, facts.reconciliationSha256),
    writeJson(
      METHANE_TECHNOLOGIES_FILE,
      'technologies',
      input.technologies as unknown as JsonValue,
      facts.technologiesSha256,
    ),
    ...rows,
    ...originals,
  ];
}

/**
 * Builds, reads back, packages and verifies one methane output. Progress counts on from 1: the
 * engine reports the reconciliation, which comes first, as 0 of 5.
 */
export async function buildMethaneExport(
  input: MethaneExportInput,
  ctx: { signal: AbortSignal; onProgress(p: JobProgress): void; pausePoint?: () => Promise<void> },
  writers: ExportWriters = DEFAULT_WRITERS,
): Promise<MethaneExportResult> {
  const step = async (phase: Msg, done: number): Promise<void> => {
    if (ctx.signal.aborted) throw cancelled();
    ctx.onProgress({ ...phaseFields(phase), done, total: 5, unit: 'items' });
    await ctx.pausePoint?.();
    if (ctx.signal.aborted) throw cancelled();
  };

  await step(tx`Writing`, 1);
  const facts = methaneFacts(input);
  const output = writeOutput(input, facts, writers);
  await step(tx`Reading back`, 2);
  const dataChecks = output.flatMap((f) => f.read(f.bytes, f.file));

  const r = input.reconciliation;
  const auditBytes = encoder.encode(input.audit.map((e) => `${canonicalJson(e as unknown as JsonValue)}\n`).join(''));
  const entry = (path: string, bytes: Uint8Array, role: MethaneExportManifest['files'][number]['role']) => ({
    path,
    size: bytes.length,
    sha256: sha256Hex(bytes),
    role,
  });
  const base: Omit<MethaneExportManifest, 'files'> = {
    format: 'tracewell-methane-export',
    formatVersion: '0.1',
    exportId: input.exportId,
    createdAt: input.at,
    appVersion: input.appVersion,
    owner: input.owner,
    output: input.output,
    project: input.project,
    reconciliation: {
      settings: { ...r.settings },
      periodHours: r.periodHours,
      draws: r.draws,
      sites: r.sites.length,
      compared: r.sites.filter((s) => s.status === 'compared').length,
      investigations: input.investigations.length,
      sha256: facts.reconciliationSha256,
    },
    datasets: structuredClone(input.datasets),
    technologies: { library: { ...input.library }, count: input.technologies.length, sha256: facts.technologiesSha256 },
    rulePacks: r.coverage.packs.map((p) => ({ ...p })),
    openWarnings: { ...facts.openWarnings },
    validation: { ok: dataChecks.length > 0 && dataChecks.every((c) => c.ok), checks: dataChecks },
    auditHead: { ...input.auditHead },
  };
  const outputFiles = output.map((f) => entry(f.file, f.bytes, f.role));
  const auditFile = entry('audit.jsonl', auditBytes, 'audit');
  // The README lists the files beside it, so it is rendered from a manifest that lists them.
  const readmeBytes = encoder.encode(
    renderMethaneReadme({ ...base, files: [...outputFiles, auditFile] }, input, facts),
  );
  const manifest: MethaneExportManifest = {
    ...base,
    files: [...outputFiles, entry('README.txt', readmeBytes, 'readme'), auditFile],
  };
  const checked = schemas.methaneExportManifest.safeParse(manifest);
  if (!checked.success) {
    throw new EngineError(
      'INTERNAL',
      tx`The export manifest is not valid: ${checked.error.issues[0]?.message ?? 'invalid'}.`,
      tx`Report this problem; the export was not written.`,
    );
  }
  const manifestBytes = encoder.encode(`${canonicalJson(manifest as unknown as JsonValue)}\n`);

  await step(tx`Packaging`, 3);
  const entries: ZipEntryInput[] = [
    ...output.map((f): ZipEntryInput =>
      f.store ? { path: f.file, data: f.bytes, store: true } : { path: f.file, data: f.bytes },
    ),
    { path: 'README.txt', data: readmeBytes },
    { path: 'manifest.json', data: manifestBytes },
    { path: 'audit.jsonl', data: auditBytes },
  ];
  const sums = checksumsFile(entries.map((e) => ({ path: e.path, sha256: sha256Hex(e.data) })));
  const zip = writeZip([...entries, { path: 'CHECKSUMS.sha256', data: encoder.encode(sums) }], { sort: true });

  await step(tx`Verifying the package`, 4);
  const packageChecks = readBack.methanePackage(zip, manifest);
  const reopened = readZip(zip);
  const inside = output.flatMap((f) =>
    reopened.has(f.file) ? f.read(reopened.read(f.file), `package:${f.file}`) : [],
  );
  const checks = [...dataChecks, ...packageChecks, ...inside];
  const ok = checks.every((c) => c.ok);
  ctx.onProgress({ ...phaseFields(tx`Done`), done: 5, total: 5, unit: 'items' });

  const packageName = `${safeBase(input.baseName)}-${input.exportId}.zip`;
  return {
    exportId: input.exportId,
    ok,
    packageName,
    packageSha256: ok ? sha256Hex(zip) : null,
    size: ok ? zip.length : 0,
    ...(ok ? { bytes: zip } : {}),
    manifest,
    validation: { ok, checks },
  };
}
