/**
 * Native engine parity (slice 2, SAD section 4.3 phase B): the Rust + DuckDB engine, spawned as a
 * real process and spoken to over stdio, must agree with the TypeScript reference engine on the
 * audit format and on every value it imports. The suite runs when the engine has been built with
 * `npm run build:native`; without the binary it is skipped and says so.
 */
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { AuditLog } from '@tw/audit';
import { EngineClient, HELD_WHILE_PAUSED, inProcessTransport, PROTOCOL_VERSION, stdioTransport } from '@tw/engine-api';
import { LocalEngine, fixedClock, seededIds } from '@tw/engine';
import { nodeFs } from '@tw/io/node';
import {
  FIXTURE_NAMES,
  fixtureBytes,
  fixturePath,
  geoKeys,
  tiePoint,
  writeTiff,
  type FixtureName,
  type TiffImageSpec,
} from '@tw/fixtures';
import { biColumns, readBack } from '@tw/export';
import {
  FGB_COLUMN,
  FGB_GEOMETRY,
  indexSize,
  writeFlatGeobuf,
  type FgbWriteFeature,
  type FgbWriteHeader,
} from '@tw/formats-flatgeobuf';
import {
  GPKG_UNDEFINED_SRS,
  gpkgGeometry,
  readGeoPackage,
  writeGeoPackage,
  writeSqlite,
  type GpkgSrs,
} from '@tw/formats-geopackage';
import { readZip, sha256Hex, writeZip } from '@tw/io';
import { openWorkbook } from '@tw/formats-xlsx';
import { readPdf } from '@tw/formats-pdf';
import {
  EMISSION_GASES,
  EMISSION_OUTPUTS,
  EMISSION_PLACES,
  EMISSION_TABLES,
  GAS_PROPERTIES,
  LNG_ENERGY_UNITS,
  MARINE_FUELS,
  NO_CONVENTIONS,
  WARMING_POTENTIAL_SETS,
  canonicalJson,
  type AuditEntry,
  type CellValue,
  type CheckSummary,
  type Conventions,
  type EmissionStatements,
  type ExportRequest,
  type ExportResult,
  type DatasetSummary,
  type FormatOptions,
  type Issue,
  type IssueOccurrence,
  type ImportPreview,
  type ImportRequestOptions,
  type JobHandle,
  type MappingTemplate,
  type ProjectManifest,
  type Decision,
  type CompareSide,
  type Comparison,
  type CompareRequest,
  type Recipe,
  type RecipePlan,
  type RecipeRun,
  type ProjectOpenReport,
  type SaveResult,
  type UserProfile,
  type StepInput,
  type StepPreview,
  type StepResult,
  type JsonValue,
  type RowWindow,
  type PlacesWindow,
  type Reconciliation,
  type ReconciliationSiteRows,
  type Attribution,
  type EngineError,
  type MethaneExportResult,
  type ExportRecord,
  type ProductionReport,
  type ReportSettings,
  type StatementSettings,
  schemas,
} from '@tw/model';
import { parsePolicy } from '@tw/rules';
import { columnDigest } from '@tw/table';
import { allUnits } from '@tw/units';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { opensBefore050, savedNowAndBefore050 } from './earlier-numbers';
import { opensAsBeforeD54, savedBeforeD54 } from './earlier-totals';
import { opensAsBeforeD53, savedBeforeD53 } from './earlier-units';
import {
  BOIL_OFF_ODDITIES,
  NOON_REPORTS,
  PASSAGES as LNG_PASSAGES,
  TANK_BY_MASS,
  drawnBoilOff,
  noonLogStep,
  noonReportStep,
  passageStep,
  refusedBoilOffSteps,
  statedHoursStep,
  tankStep,
} from './boil-off-cases';
import {
  EMISSION_CARGOES,
  EMISSION_ODDITIES,
  VOYAGE_REPORTS,
  cargoStep,
  drawnEmissions,
  refusedEmissionSteps,
  soundEmissionStep,
  voyageStep,
} from './emission-cases';
import { GAS_LOG, GAS_ODDITIES, drawnGas, gasLogStep, refusedGasSteps } from './gas-cases';
import {
  LNG_LOG,
  LNG_ODDITIES,
  LNG_STATEMENTS,
  drawnLng,
  lngLogStep,
  lngStatementStep,
  refusedLngSteps,
} from './lng-cases';
import { ENGINE_FACTORIES, PROFILE, START, engineWithPolicy } from './harness';
import { PACK, publisherKey, signPack } from './rulepack-signing';
import { beforeD47 } from './releases';
import { checkDatasetCase, runDatasetCase } from './methods';
import { basisDrawn, DRAWN_SERIES, draws, drawnDays, refusedOfTanks, TANKS } from './report-cases';
import { STATED_CARGOES, refusedStatements, statementOf } from './statement-cases';
import {
  SHIP_CARGOES,
  SHORE_CARGOES,
  SPLIT_ODDITIES,
  cargoRequest,
  drawnSplit,
  meterLines,
  meterRequest,
  refusedSplits,
} from './split-cases';
import { NATIVE_BINARY, nativeBuilt, startNative, stopNative, type NativeProcess } from './native-process';

async function allRows(engine: EngineClient, datasetId: string): Promise<RowWindow['rows']> {
  const rows: RowWindow['rows'] = [];
  for (let offset = 0; ; offset += 1000) {
    const w = await engine.getRows({ datasetId, stage: 'working', offset, limit: 1000 });
    rows.push(...w.rows);
    if (offset + 1000 >= w.totalRows) return rows;
  }
}

function digests(rows: RowWindow['rows'], columns: number): string[] {
  return Array.from({ length: columns }, (_, j) => columnDigest(rows.map((r) => r.cells[j] ?? null)));
}

/**
 * Rows of more than 10,000 different notes, one longer than a state may be, one empty, one in two
 * spacings and the first few on several rows; and of codes that are whole numbers.
 */
function stateRows(): string[] {
  const rows = ['North,,1', `North,${'x'.repeat(201)},1`, 'North, Note 3 ,2', 'North,Note 3,3'];
  for (let i = 0; i < 10_500; i++) rows.push(`North,Note ${i},${i % 7}`);
  rows.push('North,Note 1,-0', 'North,Note 10499,0');
  return rows;
}

/** An audit entry without the parts that depend on when and after what it was written. */
function content(e: AuditEntry): Partial<AuditEntry> {
  const { at: _at, prev: _prev, hash: _hash, ...rest } = e;
  return rest;
}

/**
 * Notes where two answers hold their members in a different order. Text made from an answer (a
 * geometry in the grid, a value in the log) and lists made member by member (how a file is read)
 * follow that order, and toEqual does not compare it.
 */
function orderDifferences(a: unknown, b: unknown, path: string, out: Map<string, string>): void {
  if (a instanceof Uint8Array || b instanceof Uint8Array) return;
  if (Array.isArray(a) && Array.isArray(b)) {
    a.forEach((x, i) => orderDifferences(x, b[i], `${path}[]`, out));
    return;
  }
  if (typeof a !== 'object' || a === null || Array.isArray(a)) return;
  if (typeof b !== 'object' || b === null || Array.isArray(b)) return;
  const [ka, kb] = [Object.keys(a), Object.keys(b)];
  if (ka.join('\n') !== kb.join('\n') && !out.has(path)) {
    out.set(path, `native: ${ka.join(', ')} | reference: ${kb.join(', ')}`);
  }
  const other = b as Record<string, unknown>;
  for (const [k, v] of Object.entries(a)) orderDifferences(v, other[k], `${path}.${k}`, out);
}

const CSV_FIXTURES = FIXTURE_NAMES.filter((n) => /\.(csv|tsv)$/.test(n));

const EXCEL_FIXTURES = FIXTURE_NAMES.filter((n) => /\.xlsx?$/.test(n));

/**
 * A sheet of an exported workbook as rows of values by column, without what depends on when each
 * engine wrote it: the export time in the Report sheet, and the times and hashes of the Log
 * sheet's entries. The JSON text of the Log sheet is compared as written, member order included.
 */
function workbookSheet(bytes: Uint8Array, name: string): unknown[][] | null {
  const book = openWorkbook(bytes);
  if (!book.sheets.some((s) => s.name === name)) return null;
  return book.readSheet(name).rows.map((r) => {
    const out: unknown[] = new Array(Math.max(0, ...r.cells.map((c) => c.c + 1))).fill(null);
    for (const c of r.cells) {
      let v: unknown = c.v;
      if (name === 'Report' && typeof v === 'string') v = v.replace(/created \S+ by/, 'created … by');
      out[c.c] = v;
    }
    return name === 'Log' && r.r > 0 ? out.filter((_, k) => k !== 1 && k !== 9) : out;
  });
}

const SPREADSHEET =
  'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const RELATIONSHIP = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

interface HandSheet {
  name: string;
  state?: string;
  /** The worksheet's content: sheetData and anything after it. */
  xml?: string;
  /** Before the worksheet element, such as a document type declaration. */
  prolog?: string;
  chart?: boolean;
  /** The relationship target, relative to the workbook part. */
  target?: string;
}

/**
 * A workbook written part by part, for the cell types, layouts and damage no fixture has. Shared
 * strings that start with '<' are rich text; numFmts and xfs make the styles part.
 */
function handWorkbook(
  sheets: HandSheet[],
  o: { date1904?: boolean; strings?: string[]; numFmts?: string; xfs?: number[] } = {},
): Uint8Array {
  const text = (t: string) => new TextEncoder().encode(t);
  const rels = sheets.map((s, i) =>
    s.chart
      ? `<Relationship Id="rId${i + 1}" Type="${RELATIONSHIP}/chartsheet" Target="chartsheets/sheet${i + 1}.xml"/>`
      : `<Relationship Id="rId${i + 1}" Type="${RELATIONSHIP}/worksheet" Target="${s.target ?? `worksheets/sheet${i + 1}.xml`}"/>`,
  );
  const entries = [
    {
      path: '_rels/.rels',
      data: text(
        `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${RELATIONSHIP}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
      ),
    },
    {
      path: 'xl/workbook.xml',
      data: text(
        `<?xml version="1.0" encoding="UTF-8"?><workbook ${SPREADSHEET}><workbookPr${o.date1904 === true ? ' date1904="1"' : ''}/><sheets>${sheets
          .map(
            (s, i) =>
              `<sheet name="${s.name}" sheetId="${i + 1}"${s.state === undefined ? '' : ` state="${s.state}"`} r:id="rId${i + 1}"/>`,
          )
          .join('')}</sheets></workbook>`,
      ),
    },
    {
      path: 'xl/_rels/workbook.xml.rels',
      data: text(
        `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}<Relationship Id="rIdS" Type="${RELATIONSHIP}/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rIdT" Type="${RELATIONSHIP}/styles" Target="styles.xml"/></Relationships>`,
      ),
    },
    {
      path: 'xl/sharedStrings.xml',
      data: text(
        `<?xml version="1.0"?><sst ${SPREADSHEET}>${(o.strings ?? [])
          .map((t) => (t.startsWith('<') ? `<si>${t}</si>` : `<si><t xml:space="preserve">${t}</t></si>`))
          .join('')}</sst>`,
      ),
    },
    {
      path: 'xl/styles.xml',
      data: text(
        `<?xml version="1.0"?><styleSheet ${SPREADSHEET}>${o.numFmts === undefined ? '' : `<numFmts>${o.numFmts}</numFmts>`}<cellXfs>${(
          o.xfs ?? [0]
        )
          .map((id) => `<xf numFmtId="${id}"/>`)
          .join('')}</cellXfs></styleSheet>`,
      ),
    },
  ];
  sheets.forEach((s, i) => {
    if (s.chart === true) {
      entries.push({ path: `xl/chartsheets/sheet${i + 1}.xml`, data: text(`<chartsheet ${SPREADSHEET}/>`) });
      return;
    }
    const target = s.target ?? `worksheets/sheet${i + 1}.xml`;
    const path = decodeURIComponent(target.startsWith('/') ? target.slice(1) : `xl/${target}`);
    entries.push({
      path,
      data: text(
        `<?xml version="1.0"?>${s.prolog ?? ''}<worksheet ${SPREADSHEET}>${s.xml ?? '<sheetData/>'}</worksheet>`,
      ),
    });
  });
  return writeZip(entries);
}

/** A cell element: its reference, content and attributes such as ' t="s"'. */
/**
 * Two Shapefile packages hold the same files, byte for byte, but for the date of the .dbf header
 * (bytes 1 to 3), which each engine takes from its own clock.
 */
/** The same bytes, reported by size and digest rather than byte by byte. */
function sameBytes(a: Uint8Array, b: Uint8Array, what: string): void {
  expect([a.length, sha256Hex(a)], what).toEqual([b.length, sha256Hex(b)]);
}

/** GeoPackages, the same bytes but for the time of the export, which each engine's own clock gives. */
function sameGeoPackage(a: Uint8Array, b: Uint8Array, what: string): void {
  const blank = (x: Uint8Array): Uint8Array => {
    const out = x.slice();
    const time = Buffer.from(readGeoPackage(x).layers[0]?.lastChange ?? '');
    // The first copy is gpkg_contents.last_change: its page comes before the features'.
    const at = Buffer.from(out).indexOf(time);
    if (time.length > 0 && at >= 0) out.fill(0, at, at + time.length);
    return out;
  };
  sameBytes(blank(a), blank(b), what);
}

function sameShapefile(a: Uint8Array, b: Uint8Array, what: string): void {
  const [x, y] = [readZip(a), readZip(b)];
  for (const name of ['data.shp', 'data.shx', 'data.dbf', 'data.prj', 'data.cpg', 'data.fields.csv']) {
    const [fx, fy] = [x.read(name), y.read(name)];
    if (name === 'data.dbf') {
      fx.fill(0, 1, 4);
      fy.fill(0, 1, 4);
    }
    expect(Buffer.from(fx).equals(Buffer.from(fy)), `${what}: ${name}`).toBe(true);
  }
  expect(x.has('data-long-text.csv'), `${what}: data-long-text.csv`).toBe(y.has('data-long-text.csv'));
  if (x.has('data-long-text.csv')) {
    expect(new TextDecoder().decode(x.read('data-long-text.csv'))).toBe(
      new TextDecoder().decode(y.read('data-long-text.csv')),
    );
  }
}

/**
 * A package's README without what the engines may write differently: the times of their clocks, the
 * export's ID, and the size and hash of the data files each engine writes in bytes of its own.
 */
function readmeText(r: ExportResult, ownBytes: readonly string[] = []): string {
  const lines = readZip(r.bytes as Uint8Array)
    .readText('README.txt')
    .replace(`Export ID: ${r.exportId}`, 'Export ID: <ID>')
    .replace(`Created: ${r.manifest.createdAt} by`, 'Created: <time> by')
    .replace(r.manifest.signOff?.at ?? 'no sign-off', '<time>')
    .split('\n');
  return lines
    .map((line) => {
      const file = /^ {2}(\S.*) {2}\d+ bytes {2}SHA-256 [0-9a-f]{64}$/.exec(line)?.[1];
      return file !== undefined && ownBytes.includes(file) ? `  ${file}  <size and hash>` : line;
    })
    .join('\n');
}

/** Two packages say the same in their checks, manifests and READMEs, apart from the times each engine's own clock gave; their data files. */
function samePackage(a: ExportResult, b: ExportResult, what: string): string[] {
  const failed = a.validation.checks.filter((c) => !c.ok);
  expect([failed, a.ok, a.packageName], what).toEqual([[], true, b.packageName]);
  expect(a.validation, `${what}: read-back checks`).toEqual(b.validation);
  const facts = ({ createdAt: _at, auditHead, files, signOff, ...rest }: ExportResult['manifest']) => ({
    ...rest,
    signOff: signOff && { ...signOff, at: '<time>' },
    entries: auditHead.seq,
    files: files.map((f) => [f.path, f.role]),
  });
  expect(facts(a.manifest), `${what}: manifest`).toEqual(facts(b.manifest));
  const files = b.manifest.files.filter((f) => f.role === 'data').map((f) => f.path);
  expect(readmeText(a, files), `${what}: README`).toBe(readmeText(b, files));
  return files;
}

/**
 * Two packages of a daily or monthly report say and hold the same: every part of the workbook but
 * its log byte for byte.
 */
function sameReport(a: ExportResult, b: ExportResult, what: string): void {
  const [file = ''] = samePackage(a, b, what);
  const [x, y] = [a, b].map((r) => readZip(r.bytes as Uint8Array).read(file)) as [Uint8Array, Uint8Array];
  const [p, q] = [readZip(x), readZip(y)];
  expect(p.paths(), `${what}: parts`).toEqual(q.paths());
  const clock = new RegExp(`${START.slice(0, 11)}\\d\\d:\\d\\d:\\d\\d(\\.\\d{3})?Z`, 'g');
  // The Log sheet comes last, and holds the times and hashes of the entries.
  for (const part of q.paths().slice(0, -1)) {
    expect(p.readText(part).replace(clock, '<time>'), `${what}: ${part}`).toBe(
      q.readText(part).replace(clock, '<time>'),
    );
  }
  expect(workbookSheet(x, 'Log'), `${what}: Log sheet`).toEqual(workbookSheet(y, 'Log'));
}

/** Two packages of emissions statements say and hold the same: each line of each in the same font, size and place. */
function sameStatements(a: ExportResult, b: ExportResult, what: string): void {
  const files = samePackage(a, b, what);
  const clock = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g;
  const [x, y] = [a, b].map((r) => readZip(r.bytes as Uint8Array)) as [
    ReturnType<typeof readZip>,
    ReturnType<typeof readZip>,
  ];
  for (const file of files) {
    const [p, q] = [x, y].map((zip) => {
      const { info, pages } = readPdf(zip.read(file));
      return {
        info: { ...info, CreationDate: '<time>', ModDate: '<time>' },
        pages: pages.map((page) => page.texts.map((t) => ({ ...t, text: t.text.replace(clock, '<time>') }))),
      };
    });
    expect(p, `${what}: ${file}`).toEqual(q);
    expect(x.read(file).length, `${what}: ${file}`).toBe(y.read(file).length);
  }
}

const cell = (ref: string, inner: string, attrs = '') => `<c r="${ref}"${attrs}>${inner}</c>`;
const val = (x: string | number) => `<v>${x}</v>`;

describe.skipIf(!nativeBuilt)('native engine parity (tracewell-native over a real pipe)', () => {
  let native: NativeProcess;
  let reference: EngineClient;
  const imported: string[] = [];
  const refused: string[] = [];
  /** The project file the native engine saved, for the tests that open it again. */
  let savedByNative: Uint8Array | null = null;
  /** Dataset IDs per fixture, native and reference. */
  const pairs = new Map<string, { nat: string; ref: string }>();

  beforeAll(async () => {
    native = startNative(['--fixed-clock', START, '--seed', '1', '--threads', '2', '--owner', 'Prasad']);
    reference = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
  });

  afterAll(() => {
    stopNative(native);
    reference.close();
  });

  it('speaks the same protocol version and spills to disk', async () => {
    const info = await native.client.hello();
    expect(info.name).toBe('tracewell-native');
    expect(info.protocol).toBe(PROTOCOL_VERSION);
    expect(info.capabilities.spillToDisk).toBe(true);
  });

  it('writes the first audit entry byte for byte as the reference engine does', async () => {
    const a = await native.client.newProject({ name: 'Parity', profile: { ...PROFILE } });
    const b = await reference.newProject({ name: 'Parity', profile: { ...PROFILE } });
    expect(a.id).toBe(b.id);
    expect(a.createdAt).toBe(b.createdAt);
    const [na] = (await native.client.listAudit({})).items;
    const [nb] = (await reference.listAudit({})).items;
    expect(canonicalJson(na as unknown as JsonValue)).toBe(canonicalJson(nb as unknown as JsonValue));
  });

  it.each(CSV_FIXTURES)('%s imports to the same plan, schema and values, or is refused clearly', async (name) => {
    const file = { kind: 'path' as const, path: fixturePath(name) };
    const preview: ImportPreview = await reference.sniff(file);
    const ref = await reference.awaitJob<DatasetSummary>(await reference.importFile(file, { preview }));
    let nat: DatasetSummary;
    try {
      nat = await native.client.awaitJob<DatasetSummary>(await native.client.importFile(file, { preview }));
    } catch (e) {
      refused.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      // A plan the spike cannot execute yet is refused with the reason, never imported differently.
      expect(e).toMatchObject({ code: 'PROTOCOL_MISMATCH', message: expect.stringContaining('does not support') });
      return;
    }
    expect(nat.rowCount).toBe(ref.rowCount);
    expect(await native.client.getSchema(nat.id)).toEqual({
      ...(await reference.getSchema(ref.id)),
      datasetId: nat.id,
    });

    const [natRows, refRows] = [await allRows(native.client, nat.id), await allRows(reference, ref.id)];
    expect(natRows.map((r) => r.rowId)).toEqual(refRows.map((r) => r.rowId));
    expect(digests(natRows, nat.columnCount)).toEqual(digests(refRows, ref.columnCount));
    expect(natRows.map((r) => r.cells)).toEqual(refRows.map((r) => r.cells));
    expect(natRows.map((r) => r.locator)).toEqual(refRows.map((r) => r.locator));
    imported.push(name);
    pairs.set(name, { nat: nat.id, ref: ref.id });

    const natAdd = (await native.client.listAudit({ action: ['source.add'], order: 'desc', limit: 1 }))
      .items[0] as AuditEntry;
    const refAdd = (await reference.listAudit({ action: ['source.add'], order: 'desc', limit: 1 }))
      .items[0] as AuditEntry;
    expect(content(natAdd)).toEqual({
      ...content(refAdd),
      seq: natAdd.seq,
      target: { ...refAdd.target, datasetId: nat.id },
    });
  });

  it.each(CSV_FIXTURES)('%s raises the same issues with the same rows and messages', async (name) => {
    const pair = pairs.get(name);
    expect(pair, 'imported by both engines').toBeDefined();
    const { nat, ref } = pair as { nat: string; ref: string };
    const [natSummary, refSummary] = [
      await native.client.awaitJob<CheckSummary>(await native.client.runChecks(nat)),
      await reference.awaitJob<CheckSummary>(await reference.runChecks(ref)),
    ];
    const { durationMs: _a, datasetId: _b, ...natRest } = natSummary;
    const { durationMs: _c, datasetId: _d, ...refRest } = refSummary;
    expect(natRest).toEqual(refRest);
    const natIssues = (await native.client.listIssues({ datasetId: nat, limit: 1000 })).items;
    const refIssues = (await reference.listIssues({ datasetId: ref, limit: 1000 })).items;
    // Issue IDs hash the dataset ID, which differs between the two projects; the rest must agree.
    const comparable = (i: Issue) => {
      const { id: _id, datasetId: _ds, firstSeenSeq: _f, lastCheckedSeq: _l, ...rest } = i;
      return rest;
    };
    expect(natIssues.map(comparable)).toEqual(refIssues.map(comparable));
    const { datasetId: _h1, ...natHealth } = await native.client.getHealth(nat);
    const { datasetId: _h2, ...refHealth } = await reference.getHealth(ref);
    expect(natHealth).toEqual(refHealth);
    if (process.env['TW_DEBUG'] === '1')
      console.log(name, natIssues.map((i) => `${i.ruleId}:${i.counts.open}`).join(' '));
    for (const [i, issue] of natIssues.entries()) {
      const other = refIssues[i] as Issue;
      const page = { offset: 0, limit: 50 };
      const [a, b] = [
        await native.client.listOccurrences(issue.id, page),
        await reference.listOccurrences(other.id, page),
      ];
      const strip = (o: IssueOccurrence) => ({ ...o, issueId: '' });
      expect({ ...a, items: a.items.map(strip) }, issue.ruleId).toEqual({ ...b, items: b.items.map(strip) });
    }
  });

  it.each(CSV_FIXTURES)(
    '%s exports Excel, CSV, Power BI and Parquet packages that both engines verify',
    async (name) => {
      const { nat, ref } = pairs.get(name) as { nat: string; ref: string };
      for (const profile of ['excel', 'csv', 'bi', 'parquet'] as const) {
        const a = await native.client.awaitJob<ExportResult>(
          await native.client.exportData({ datasetId: nat, profile }),
        );
        const b = await reference.awaitJob<ExportResult>(await reference.exportData({ datasetId: ref, profile }));
        expect(
          a.validation.checks.filter((c) => !c.ok),
          `${profile}: native checks`,
        ).toEqual([]);
        expect([a.ok, b.ok]).toEqual([true, true]);
        expect(a.manifest.dataset.columns, profile).toEqual(b.manifest.dataset.columns);
        expect(a.manifest.dataset.viewDigest).toBe(b.manifest.dataset.viewDigest);
        expect(a.validation.checks.map((c) => `${c.id} ${c.file ?? ''}`)).toEqual(
          b.validation.checks.map((c) => `${c.id} ${c.file ?? ''}`),
        );
        // The reference engine's readers verify the native package and its data file independently.
        const zip = a.bytes as Uint8Array;
        expect(readBack.package(zip, a.manifest).filter((c) => !c.ok)).toEqual([]);
        const dataFile = profile === 'excel' ? 'data.xlsx' : profile === 'bi' ? 'data.csv' : `data.${profile}`;
        const ownBytes = profile === 'excel' || profile === 'parquet' ? [dataFile] : [];
        expect(readmeText(a, ownBytes), `${profile}: README`).toBe(readmeText(b, ownBytes));
        const data = readZip(zip).read(dataFile);
        const shape = { rowCount: a.manifest.dataset.rowCount, columns: a.manifest.dataset.columns };
        const parts = (r: ExportResult) => {
          const z = readZip(r.bytes as Uint8Array);
          return { csv: z.read('data.csv'), fields: z.read('fields.csv'), script: z.read('data.pq') };
        };
        const checks =
          profile === 'csv'
            ? readBack.csv(data, shape, dataFile)
            : profile === 'bi'
              ? readBack.bi(parts(a), shape, dataFile, { columns: biColumns((await reference.getSchema(ref)).columns) })
              : profile === 'excel'
                ? readBack.xlsx(data, shape, dataFile, { expectData: true, expectedLogRows: a.manifest.auditHead.seq })
                : await readBack.parquet(data, shape, dataFile);
        expect(
          checks.filter((c) => !c.ok),
          `${profile}: reference read-back of the native file`,
        ).toEqual([]);
        // Both workbooks hold the same sheets, apart from what the engines' clocks put in them.
        if (profile === 'excel') {
          const other = readZip(b.bytes as Uint8Array).read(dataFile);
          for (const sheet of ['Data', 'Report', 'Log']) {
            expect(workbookSheet(data, sheet), `${sheet} sheet`).toEqual(workbookSheet(other, sheet));
          }
        }
        // Both engines write the same CSV, byte for byte; for Power BI and Tableau, the same field
        // list and Power Query script too.
        if (profile === 'csv') expect(data).toEqual(readZip(b.bytes as Uint8Array).read(dataFile));
        if (profile === 'bi') expect(parts(a)).toEqual(parts(b));
      }
      // And the same with formulas neutralised.
      const req = { profile: 'csv' as const, neutralizeFormulas: true };
      const a = await native.client.awaitJob<ExportResult>(await native.client.exportData({ datasetId: nat, ...req }));
      const b = await reference.awaitJob<ExportResult>(await reference.exportData({ datasetId: ref, ...req }));
      expect([a.ok, b.ok, a.manifest.options]).toEqual([true, true, { neutralizeFormulas: true }]);
      const csv = (r: ExportResult) => readZip(r.bytes as Uint8Array).read('data.csv');
      expect(csv(a)).toEqual(csv(b));
    },
  );

  it.each(CSV_FIXTURES)(
    '%s: both engines write the same PDF report, line for line and place for place',
    async (name) => {
      const { nat, ref } = pairs.get(name) as { nat: string; ref: string };
      const a = await native.client.awaitJob<ExportResult>(
        await native.client.exportData({ datasetId: nat, profile: 'pdf' }),
      );
      const b = await reference.awaitJob<ExportResult>(await reference.exportData({ datasetId: ref, profile: 'pdf' }));
      expect(
        a.validation.checks.filter((c) => !c.ok),
        'native checks',
      ).toEqual([]);
      expect([a.ok, b.ok]).toEqual([true, true]);
      expect(a.validation.checks.map((c) => [c.id, c.file ?? ''])).toEqual(
        b.validation.checks.map((c) => [c.id, c.file ?? '']),
      );
      expect(readBack.package(a.bytes as Uint8Array, a.manifest).filter((c) => !c.ok)).toEqual([]);
      // Apart from what each engine's clock put in it, every line is the same text, in the same
      // font and size, at the same place on the same page; the layout and writer are shown to give
      // the same bytes by the golden file both engines' unit tests write.
      const time = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{3}Z)?/g;
      const pages = (r: ExportResult, id: string) =>
        readPdf(readZip(r.bytes as Uint8Array).read('report.pdf')).pages.map((p) =>
          p.texts.map((t) => ({ ...t, text: t.text.replace(`(${id})`, '(dataset)').replace(time, '<time>') })),
        );
      expect(pages(a, nat)).toEqual(pages(b, ref));
    },
  );

  it('exports Excel workbooks the same way: long text, early dates, workbook sources and profile statuses', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tw-excel-export-'));
    // A note longer than an Excel cell holds, beside short text; and a date Excel cannot store.
    writeFileSync(
      join(folder, 'long-text.csv'),
      `well,note,rate\nA,${'é'.repeat(16_000)}${'x'.repeat(17_000)},1.5\nB,short,2\n`,
    );
    writeFileSync(join(folder, 'early.csv'), 'well,day\nA,1899-12-01\nB,2020-01-02\n');
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const settle = (run: () => Promise<unknown>) =>
      run().then(
        (v) => v,
        (err: { code: string; message: string; fix: string }) => ({
          code: err.code,
          message: err.message,
          fix: err.fix,
        }),
      );
    const exported = async (e: EngineClient, datasetId: string) =>
      e.awaitJob<ExportResult>(await e.exportData({ datasetId, profile: 'excel' }));
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Excel', profile: { ...PROFILE } });
      const files = [
        join(folder, 'long-text.csv'),
        join(folder, 'early.csv'),
        fixturePath('xlsx_merged_two_row_header_units.xlsx'),
        fixturePath('xls_date1904.xls'),
      ];
      for (const [i, path] of files.entries()) {
        const file = { kind: 'path' as const, path };
        for (const e of [nat.client, lite]) await e.awaitJob<DatasetSummary>(await e.importFile(file));
        const id = `d${i + 1}`;
        // The profile list says before the export what the Excel profile will substitute.
        const statuses = async (e: EngineClient) => e.listExportProfiles(id);
        expect(await statuses(nat.client), `${path}: profiles`).toEqual(await statuses(lite));
        const [a, b] = [await settle(() => exported(nat.client, id)), await settle(() => exported(lite, id))];
        if ('code' in (b as object)) {
          expect(a, `${path}: refusal`).toEqual(b);
          continue;
        }
        const [x, y] = [a as ExportResult, b as ExportResult];
        expect(
          x.validation.checks.filter((c) => !c.ok),
          `${path}: native checks`,
        ).toEqual([]);
        expect([x.ok, y.ok]).toEqual([true, true]);
        expect(x.manifest.substitutions, path).toEqual(y.manifest.substitutions);
        expect(x.manifest.files.map((f) => [f.path, f.role])).toEqual(y.manifest.files.map((f) => [f.path, f.role]));
        expect(x.validation.checks.map((c) => [c.id, c.file ?? '', c.detail])).toEqual(
          y.validation.checks.map((c) => [c.id, c.file ?? '', c.detail]),
        );
        expect(readBack.package(x.bytes as Uint8Array, x.manifest).filter((c) => !c.ok)).toEqual([]);
        expect(readmeText(x, ['data.xlsx']), `${path}: README`).toBe(readmeText(y, ['data.xlsx']));
        const [zx, zy] = [readZip(x.bytes as Uint8Array), readZip(y.bytes as Uint8Array)];
        for (const sheet of ['Data', 'Report', 'Log']) {
          expect(workbookSheet(zx.read('data.xlsx'), sheet), `${path}: ${sheet} sheet`).toEqual(
            workbookSheet(zy.read('data.xlsx'), sheet),
          );
        }
        for (const extra of ['data-long-text.csv', 'data.csv']) {
          expect(zx.has(extra), extra).toBe(zy.has(extra));
          if (zy.has(extra)) expect(zx.read(extra), extra).toEqual(zy.read(extra));
        }
      }
      // The long note went to its own file, row for row with the Data sheet.
      const longText = await exported(nat.client, 'd1');
      expect(longText.manifest.substitutions.map((s) => [s.ruleId, s.what])).toEqual([
        ['TW-EXP-002', 'the column note'],
      ]);
      expect(longText.manifest.files.map((f) => f.path)).toContain('data-long-text.csv');
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('exports for Power BI and Tableau the same way: decimals, date-times, script text and refusals', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tw-bi-export-'));
    // Numbers that JavaScript writes with an exponent, date-times with and without milliseconds,
    // a name that says UTC already, and a header the script must escape.
    writeFileSync(
      join(folder, 'forms.csv'),
      [
        'well,x,count,reading time,Time UTC,on,"say ""hi"" #(now)"',
        'A,1e21,12345678901234,2026-01-01T06:15:30.250Z,2026-01-01T06:15:30Z,true,a',
        'B,0.0000001,-7,2026-02-03T00:00:00Z,2026-02-03T00:00:00.001Z,false,"b, ""c"""',
        'C,-2.5e-300,0,,,,',
        'D,1.7976931348623157e308,42,2026-12-31T23:59:59.999Z,2026-12-31T23:59:59Z,true,',
        '',
      ].join('\n'),
    );
    // Two names Power BI takes for one column.
    writeFileSync(join(folder, 'clash.csv'), 'Rate,rate\n1,2\n');
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const settle = (run: () => Promise<unknown>) =>
      run().then(
        (v) => v,
        (err: { code: string; message: string; fix: string }) => ({
          code: err.code,
          message: err.message,
          fix: err.fix,
        }),
      );
    const exported = async (e: EngineClient, datasetId: string) =>
      e.awaitJob<ExportResult>(await e.exportData({ datasetId, profile: 'bi', neutralizeFormulas: true }));
    const parts = (r: ExportResult) => {
      const z = readZip(r.bytes as Uint8Array);
      return { csv: z.read('data.csv'), fields: z.read('fields.csv'), script: z.read('data.pq') };
    };
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'BI', profile: { ...PROFILE } });
      for (const [i, name] of ['forms.csv', 'clash.csv'].entries()) {
        const file = { kind: 'path' as const, path: join(folder, name) };
        for (const e of [nat.client, lite]) await e.awaitJob<DatasetSummary>(await e.importFile(file));
        const id = `d${i + 1}`;
        const statuses = async (e: EngineClient) => e.listExportProfiles(id);
        expect(await statuses(nat.client), `${name}: profiles`).toEqual(await statuses(lite));
        const [a, b] = [await settle(() => exported(nat.client, id)), await settle(() => exported(lite, id))];
        if (name === 'clash.csv') {
          expect(b).toMatchObject({ message: expect.stringContaining('would both be headed rate') });
          expect(a, `${name}: refusal`).toEqual(b);
          continue;
        }
        const [x, y] = [a as ExportResult, b as ExportResult];
        expect(
          x.validation.checks.filter((c) => !c.ok),
          `${name}: native checks`,
        ).toEqual([]);
        expect([x.ok, y.ok]).toEqual([true, true]);
        // Neither engine neutralises formulas for Power BI and Tableau.
        expect([x.manifest.options, y.manifest.options]).toEqual([
          { neutralizeFormulas: false },
          { neutralizeFormulas: false },
        ]);
        expect(x.validation.checks.map((c) => [c.id, c.file ?? '', c.detail])).toEqual(
          y.validation.checks.map((c) => [c.id, c.file ?? '', c.detail]),
        );
        expect(parts(x)).toEqual(parts(y));
        const csv = new TextDecoder().decode(parts(x).csv);
        expect(csv).toContain('1000000000000000000000.0');
        expect(csv).toContain('0.0000001,');
        expect(csv).toContain('2026-01-01 06:15:30.250,2026-01-01 06:15:30,');
        const text = (r: ExportResult, f: string) => readZip(r.bytes as Uint8Array).readText(f);
        expect(text(x, 'data.pq')).toContain('{"say ""hi"" #(#)(now)", type text}');
        expect(text(x, 'README.txt').split('POWER BI AND TABLEAU')[1]?.split('VALIDATION')[0]).toBe(
          text(y, 'README.txt').split('POWER BI AND TABLEAU')[1]?.split('VALIDATION')[0],
        );
        expect(readBack.package(x.bytes as Uint8Array, x.manifest).filter((c) => !c.ok)).toEqual([]);
      }
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('writes a large package to the file it is given rather than through the pipe', async () => {
    const pair = pairs.get('csv_well_daily_golden.csv') as { nat: string };
    const path = join(native.workdir, 'golden.zip');
    const a = await native.client.awaitJob<ExportResult>(
      await native.client.exportData({ datasetId: pair.nat, profile: 'parquet', target: { kind: 'path', path } }),
    );
    expect(a).toMatchObject({ ok: true, path });
    expect(a.bytes).toBeUndefined();
    expect(readBack.package(new Uint8Array(readFileSync(path)), a.manifest).filter((c) => !c.ok)).toEqual([]);
    const created = (await native.client.listAudit({ action: ['export.create'], order: 'desc', limit: 1 })).items[0];
    expect(created?.payload).toMatchObject({ record: { packageSha256: a.packageSha256, profile: 'parquet' } });
  });

  it('imports every delimited fixture, and would refuse a plan it cannot execute rather than guess', () => {
    // Parity grows by moving names from refused to imported; it never drops silently.
    if (process.env['TW_DEBUG'] === '1') console.log(JSON.stringify({ imported, refused }, null, 1));
    expect(refused).toEqual([]);
    expect(imported).toHaveLength(CSV_FIXTURES.length);
  });

  it('keeps an audit chain the reference engine verifies', async () => {
    const summary = await native.client.getProject();
    const entries = (await native.client.listAudit({ limit: 1000 })).items;
    expect(entries.length).toBeGreaterThan(1);
    const jsonl = entries.map((e) => `${canonicalJson(e as unknown as JsonValue)}\n`).join('');
    const { report } = AuditLog.fromJsonl(summary.id, jsonl);
    expect(report).toEqual({ ok: true, entries: entries.length });
    expect(await native.client.verifyAudit()).toEqual({ ok: true, entries: entries.length });
  });

  it('computes the same column statistics on the golden well file', async () => {
    const file = { kind: 'path' as const, path: fixturePath('csv_well_daily_golden.csv') };
    const preview = await reference.sniff(file);
    const nat = await native.client.awaitJob<DatasetSummary>(await native.client.importFile(file, { preview }));
    const ref = await reference.awaitJob<DatasetSummary>(await reference.importFile(file, { preview }));
    const schema = await reference.getSchema(ref.id);
    for (const c of schema.columns) {
      const [a, b] = [await native.client.getColumnStats(nat.id, c.id), await reference.getColumnStats(ref.id, c.id)];
      const pick = (s: typeof a) => ({
        count: s.count,
        nulls: s.nulls,
        rawRejected: s.rawRejected,
        distinct: s.distinct,
        min: s.min,
        max: s.max,
      });
      expect(pick(a), c.name).toEqual(pick(b));
      if (b.mean !== null) expect(Math.abs((a.mean ?? 0) - b.mean) / Math.max(1, Math.abs(b.mean))).toBeLessThan(1e-12);
    }
  });

  const issuesOf = async (e: EngineClient, datasetId: string) => (await e.listIssues({ datasetId, limit: 1000 })).items;
  // Issue IDs hash the dataset ID, so the same rule on the same columns names an issue in both.
  const issueKey = (i: Issue) => `${i.ruleId}|${i.columns.join(',')}`;
  const comparableIssue = (i: Issue) => {
    const { id: _id, datasetId: _ds, firstSeenSeq: _f, lastCheckedSeq: _l, comments, ...rest } = i;
    return { ...rest, comments: comments.map((c) => ({ by: c.by, text: c.text })) };
  };
  /** What an entry says, without what depends on its place in each engine's log and project. */
  const said = (e: AuditEntry) => {
    const { seq: _s, at: _a, prev: _p, hash: _h, target, payload, ...rest } = e;
    const t: Record<string, unknown> = { ...target };
    for (const k of ['datasetId', 'issueId', 'seq']) if (k in t) t[k] = k;
    const pay = payload as Record<string, unknown> | undefined;
    const keep =
      pay !== undefined && 'previousEditSeq' in pay
        ? { ...pay, previousEditSeq: pay['previousEditSeq'] !== null }
        : pay;
    return { ...rest, target: t, ...(keep === undefined ? {} : { payload: keep }) };
  };
  /** Occurrences with the action of the entry that decided each, rather than its seq. */
  const occurrencesOf = async (e: EngineClient, id: string) => {
    const log = await allAudit(e);
    const items = (await e.listOccurrences(id, { offset: 0, limit: 1000 })).items;
    return items.map((o) => ({
      ...o,
      issueId: '',
      decidedBy: o.decidedBy === null ? null : (log.find((x) => x.seq === o.decidedBy)?.action ?? 'missing'),
    }));
  };
  /** A dataset as both engines show it: issues, occurrences, health, rows, statistics, summary. */
  const samePair = async (n: string, r: string, why: string) => {
    const [a, b] = [await issuesOf(native.client, n), await issuesOf(reference, r)];
    expect(a.map(comparableIssue), `${why}: issues of ${n}`).toEqual(b.map(comparableIssue));
    for (const [i, x] of a.entries()) {
      expect(await occurrencesOf(native.client, x.id), `${why}: ${x.ruleId}`).toEqual(
        await occurrencesOf(reference, (b[i] as Issue).id),
      );
    }
    const [ha, hb] = [await native.client.getHealth(n), await reference.getHealth(r)];
    expect({ ...ha, datasetId: '' }, `${why}: health`).toEqual({ ...hb, datasetId: '' });
    const [ra, rb] = [await allRows(native.client, n), await allRows(reference, r)];
    const grid = (x: RowWindow['rows'][number]) => [x.rowId, x.cells, x.edited, x.issue];
    expect(ra.map(grid), `${why}: rows`).toEqual(rb.map(grid));
    const [sa, sb] = [await native.client.getSchema(n), await reference.getSchema(r)];
    expect(sa.rowCount, `${why}: schema`).toBe(sb.rowCount);
    for (const c of sb.columns) {
      const pickStats = (x: Awaited<ReturnType<EngineClient['getColumnStats']>>) => ({
        count: x.count,
        nulls: x.nulls,
        rawRejected: x.rawRejected,
        distinct: x.distinct,
        min: x.min,
        max: x.max,
      });
      expect(pickStats(await native.client.getColumnStats(n, c.id)), `${why}: ${c.name}`).toEqual(
        pickStats(await reference.getColumnStats(r, c.id)),
      );
    }
    const summary = async (e: EngineClient, id: string) => {
      const p = await e.getProject();
      const d = p.datasets.find((x) => x.id === id);
      return { area: p.projectArea, rows: d?.rowCount, output: d?.outputRowCount };
    };
    expect(await summary(native.client, n), `${why}: project`).toEqual(await summary(reference, r));
  };

  it('takes the same decisions, with the same entries, issues, rows, health and export', async () => {
    const { nat, ref } = pairs.get('csv_duplicates_rows_and_keys.csv') as { nat: string; ref: string };
    const geo = pairs.get('csv_latlon_swapped_out_of_range.csv') as { nat: string; ref: string };
    const issue = async (ruleId: string) => {
      const a = (await issuesOf(native.client, nat)).find((i) => i.ruleId === ruleId && i.scope === 'rows') as Issue;
      const b = (await issuesOf(reference, ref)).find((i) => issueKey(i) === issueKey(a)) as Issue;
      return { a, b };
    };
    const agree = async (why: string) => {
      await samePair(nat, ref, why);
      await samePair(geo.nat, geo.ref, why);
    };
    const both = async (
      why: string,
      make: (ids: { dataset: string; issue: (i: { a: Issue; b: Issue }) => string; seq: number }) => Decision,
      seqs?: [number, number],
    ) => {
      const a = await native.client.decide(make({ dataset: nat, issue: (i) => i.a.id, seq: seqs?.[0] ?? 0 }));
      const b = await reference.decide(make({ dataset: ref, issue: (i) => i.b.id, seq: seqs?.[1] ?? 0 }));
      expect(a.map(said), `${why}: entries`).toEqual(b.map(said));
      await agree(why);
      return [(a[0] as AuditEntry).seq, (b[0] as AuditEntry).seq] as [number, number];
    };

    const dup = await issue('TW-DQ-003');
    const time = await issue('TW-TIME-001');
    await both('comment', (x) => ({
      kind: 'comment_issue',
      issueId: x.issue(dup),
      text: '  Checked with the field team  ',
    }));
    const first = dup.a.openRows.ranges[0]?.[0] as number;
    const accepted = await both('accept', (x) => ({
      kind: 'accept_issue',
      issueId: x.issue(dup),
      rows: [first],
      reason: 'Confirmed by the operator',
    }));
    const excluded = await both('exclude by issue', (x) => ({
      kind: 'exclude_rows',
      datasetId: x.dataset,
      rows: { issueId: x.issue(time) },
      reason: 'Test records from commissioning',
    }));
    await both('exclude rows', (x) => ({
      kind: 'exclude_rows',
      datasetId: x.dataset,
      rows: [0, 1],
      reason: 'Header rows sent twice',
    }));
    await both(
      'revert the acceptance',
      (x) => ({ kind: 'revert', seq: x.seq, reason: 'Accepted by mistake' }),
      accepted,
    );
    await both('project area', () => ({
      kind: 'set_project_area',
      bbox: [-10, 40, 10, 60],
      reason: 'North Sea licence area',
    }));
    await both(
      'revert the exclusion',
      (x) => ({ kind: 'revert', seq: x.seq, reason: 'The records are real' }),
      excluded,
    );
    await both('accept everything open', (x) => ({
      kind: 'accept_issue',
      issueId: x.issue(dup),
      rows: 'all',
      reason: 'Known duplicates from the historian',
    }));

    // Refusals give the same code and message in both engines.
    const refusal = async (make: (dataset: string, issueId: string) => Decision) => {
      const out: unknown[] = [];
      for (const [e, dataset, id] of [
        [native.client, nat, dup.a.id],
        [reference, ref, dup.b.id],
      ] as const) {
        out.push(
          await e.decide(make(dataset, id)).then(
            () => 'accepted',
            (err: unknown) => ({
              code: (err as { code: string }).code,
              message: (err as Error).message.replaceAll(id, 'ID').replaceAll(dataset, 'DS'),
            }),
          ),
        );
      }
      expect(out[0]).toEqual(out[1]);
      expect(out[0]).not.toBe('accepted');
    };
    await refusal((_, id) => ({ kind: 'accept_issue', issueId: id, rows: [first], reason: 'ab' }));
    await refusal((_, id) => ({ kind: 'accept_issue', issueId: id, rows: [first, 99999], reason: 'Already done' }));
    await refusal((_, id) => ({ kind: 'accept_issue', issueId: id, rows: 'all', reason: 'Nothing left open' }));
    await refusal((dataset) => ({
      kind: 'exclude_rows',
      datasetId: dataset,
      rows: [0, 1],
      reason: 'Excluded already',
    }));
    await refusal((dataset) => ({
      kind: 'exclude_rows',
      datasetId: dataset,
      rows: [5, 123456],
      reason: 'Past the end',
    }));
    await refusal((_, id) => ({ kind: 'comment_issue', issueId: id, text: '   ' }));
    await refusal(() => ({ kind: 'set_project_area', bbox: [10, 60, -10, 40], reason: 'South above north' }));
    await refusal(() => ({ kind: 'revert', seq: 99999, reason: 'No such entry' }));
    await refusal(() => ({ kind: 'revert', seq: 1, reason: 'Undo the project' }));
    await refusal(() => ({ kind: 'accept_issue', issueId: 'I-000000000000', rows: 'all', reason: 'Unknown issue' }));

    // The export leaves the excluded rows out, and both engines describe it the same way.
    const a = await native.client.awaitJob<ExportResult>(
      await native.client.exportData({ datasetId: nat, profile: 'parquet' }),
    );
    const b = await reference.awaitJob<ExportResult>(
      await reference.exportData({ datasetId: ref, profile: 'parquet' }),
    );
    expect([a.ok, b.ok]).toEqual([true, true]);
    expect([a.manifest.dataset.rowCount, a.manifest.excludedRows]).toEqual([
      b.manifest.dataset.rowCount,
      b.manifest.excludedRows,
    ]);
    expect(a.manifest.excludedRows).toBeGreaterThan(0);
    expect(a.manifest.dataset.viewDigest).toBe(b.manifest.dataset.viewDigest);
    expect(a.manifest.openIssues).toEqual(b.manifest.openIssues);
  });

  it('edits cells the same way, with the same entries, values, issues and refusals', async () => {
    const dates = pairs.get('csv_dates_ambiguous_and_mixed.csv') as { nat: string; ref: string };
    const nulls = pairs.get('csv_null_markers.csv') as { nat: string; ref: string };
    const column = async (datasetId: string, name: string) =>
      (await reference.getSchema(datasetId)).columns.find((c) => c.name.startsWith(name))?.id as string;
    const [logged, pressure] = [await column(dates.ref, 'logged'), await column(nulls.ref, 'Pressure')];
    const pick = (o: { nat: string; ref: string }, engine: 'nat' | 'ref') => o[engine];
    /** An edit in both engines; the entries must say the same and the datasets agree after it. */
    const edit = async (
      why: string,
      on: { nat: string; ref: string },
      make: (dataset: string, seq: number) => Decision,
      seqs?: [number, number],
    ) => {
      const a = await native.client.decide(make(pick(on, 'nat'), seqs?.[0] ?? 0));
      const b = await reference.decide(make(pick(on, 'ref'), seqs?.[1] ?? 0));
      expect(a.map(said), `${why}: entries`).toEqual(b.map(said));
      await samePair(on.nat, on.ref, why);
      return [(a[0] as AuditEntry).seq, (b[0] as AuditEntry).seq] as [number, number];
    };
    const refusal = async (
      on: { nat: string; ref: string },
      make: (dataset: string, seq: number) => Decision,
      seqs?: [number, number],
    ) => {
      const out: unknown[] = [];
      for (const [e, dataset, seq] of [
        [native.client, on.nat, seqs?.[0] ?? 0],
        [reference, on.ref, seqs?.[1] ?? 0],
      ] as const) {
        out.push(
          await e.decide(make(dataset, seq)).then(
            () => 'accepted',
            (err: unknown) => {
              const e = err as EngineError;
              const norm = (text: string) => text.replaceAll(dataset, 'DS').replace(/entry \d+/g, 'entry N');
              return {
                code: e.code,
                message: norm(e.message),
                // The templates a translation reads are the same in both engines (UI-09, D-29); the
                // values are compared in the message, where the entry numbers are set aside.
                messageText: e.messageText?.template,
                fixText: e.fixText?.template,
              };
            },
          ),
        );
      }
      expect(out[0]).toEqual(out[1]);
      expect(out[0]).not.toBe('accepted');
    };

    // A date that did not parse, corrected: its row leaves the issue and its raw text stops counting.
    await edit('correct a date', dates, (d) => ({
      kind: 'edit_cell',
      datasetId: d,
      rowId: 2,
      columnId: logged,
      value: { text: '2026-02-03' },
      reason: 'Field log says 3 February',
    }));
    // A null marker replaced, then edited again, then the edits reverted in turn.
    const first = await edit('replace a null marker', nulls, (d) => ({
      kind: 'edit_cell',
      datasetId: d,
      rowId: 1,
      columnId: pressure,
      value: { text: '1510.0' },
      reason: 'Gauge read from the chart',
    }));
    const second = await edit('edit it again', nulls, (d) => ({
      kind: 'edit_cell',
      datasetId: d,
      rowId: 1,
      columnId: pressure,
      value: { value: 1511.5 },
      reason: 'Chart re-read at the office',
    }));
    await refusal(nulls, (_, seq) => ({ kind: 'revert', seq, reason: 'Back to the marker' }), first);
    await edit(
      'revert the second edit',
      nulls,
      (_, seq) => ({ kind: 'revert', seq, reason: 'Office reading was wrong' }),
      second,
    );
    await edit('empty a cell', nulls, (d) => ({
      kind: 'edit_cell',
      datasetId: d,
      rowId: 3,
      columnId: pressure,
      value: { value: null },
      reason: 'Transmitter fault that day',
    }));
    await refusal(dates, (d) => ({
      kind: 'edit_cell',
      datasetId: d,
      rowId: 0,
      columnId: logged,
      value: { text: 'yesterday' },
      reason: 'Not a date',
    }));
    await refusal(nulls, (d) => ({
      kind: 'edit_cell',
      datasetId: d,
      rowId: 0,
      columnId: pressure,
      value: { value: 'high' },
      reason: 'Text in a number',
    }));
    // An edit that names no value is refused, not taken as one that empties the cell.
    for (const none of [null, {}, { text: 5 }, 'high']) {
      await refusal(nulls, (d) => ({
        kind: 'edit_cell',
        datasetId: d,
        rowId: 0,
        columnId: pressure,
        value: none as unknown as { text: string },
        reason: 'No value given',
      }));
    }
    await refusal(nulls, (d) => ({
      kind: 'edit_cell',
      datasetId: d,
      rowId: 999,
      columnId: pressure,
      value: { value: 1 },
      reason: 'Past the end',
    }));
    await refusal(nulls, (d) => ({
      kind: 'edit_cell',
      datasetId: d,
      rowId: 0,
      columnId: 'c99',
      value: { value: 1 },
      reason: 'No such column',
    }));
    await refusal(nulls, (d) => ({
      kind: 'edit_cell',
      datasetId: d,
      rowId: 0,
      columnId: pressure,
      value: { value: 1 },
      reason: 'x',
    }));

    // The edited values reach the exports, in row order, as the reference engine writes them.
    for (const profile of ['csv', 'parquet'] as const) {
      const a = await native.client.awaitJob<ExportResult>(
        await native.client.exportData({ datasetId: nulls.nat, profile }),
      );
      const b = await reference.awaitJob<ExportResult>(await reference.exportData({ datasetId: nulls.ref, profile }));
      expect([a.ok, b.ok], profile).toEqual([true, true]);
      expect(a.manifest.dataset.viewDigest, profile).toBe(b.manifest.dataset.viewDigest);
      if (profile === 'csv') {
        const csv = (r: ExportResult) => readZip(r.bytes as Uint8Array).read('data.csv');
        expect(csv(a)).toEqual(csv(b));
      }
    }
  });

  it('applies the same steps, with the same previews, results, views, refusals and export', async () => {
    const { nat, ref } = pairs.get('csv_well_daily_golden.csv') as { nat: string; ref: string };
    const cols = (await reference.getSchema(ref)).columns;
    const id = (name: string) => cols.find((c) => c.name === name)?.id as string;
    const [pressure, temperature, date, well] = [id('Pressure'), id('Temperature'), id('date'), id('well_id')];
    const kpa = `${pressure}~kPa`;
    const degC = `${temperature}~degC`;
    const preview = async (s: StepInput) => {
      // A refusal's message and fix, and their templates, are the same in both engines.
      const shape = (x: StepPreview) => {
        if (x.ok) return x;
        const { code, message, messageText, fix, fixText } = x.error ?? {};
        return { ok: false, error: { code, message, messageText, fix, fixText }, description: x.description };
      };
      const [a, b] = [await native.client.previewStep(nat, s), await reference.previewStep(ref, s)];
      expect(shape(a), JSON.stringify(s)).toEqual(shape(b));
      return a;
    };
    /** Both engines' output stage: schema and rows. */
    const sameOutput = async (why: string) => {
      // A converted column's unit names the entry that set it; the logs differ in length.
      const schemaOf = async (e: EngineClient, datasetId: string, stage: 'working' | 'output') =>
        JSON.parse(
          JSON.stringify({ ...(await e.getSchema(datasetId, stage)), datasetId: '' })
            .replace(/audit entry \d+/g, 'audit entry N')
            .replace(/"overriddenBy":\d+/g, '"overriddenBy":0'),
        ) as unknown;
      for (const stage of ['working', 'output'] as const) {
        expect(await schemaOf(native.client, nat, stage), `${why}: ${stage} schema`).toEqual(
          await schemaOf(reference, ref, stage),
        );
      }
      const rows = async (e: EngineClient, datasetId: string) => {
        const out: RowWindow[] = [];
        for (let offset = 0; ; offset += 100) {
          const w = await e.getRows({ datasetId, stage: 'output', offset, limit: 100 });
          out.push({ ...w, datasetId: '' });
          if (offset + 100 >= w.totalRows) return out;
        }
      };
      expect(await rows(native.client, nat), `${why}: output rows`).toEqual(await rows(reference, ref));
    };
    const apply = async (why: string, s: StepInput) => {
      await preview(s);
      const run = async (e: EngineClient, datasetId: string) =>
        e.awaitJob<StepResult>(await e.applyStep(datasetId, s, `Step: ${why}`));
      const [a, b] = [await run(native.client, nat), await run(reference, ref)];
      const shape = (x: StepResult) => ({ ...x, audit: said(x.audit), step: { ...x.step, seq: 0 } });
      expect(shape(a), `${why}: result`).toEqual(shape(b));
      await samePair(nat, ref, why);
      await sameOutput(why);
      return [a.audit.seq, b.audit.seq] as [number, number];
    };
    const refused = async (why: string, run: (e: EngineClient, datasetId: string) => Promise<unknown>) => {
      const out: unknown[] = [];
      for (const [e, datasetId] of [
        [native.client, nat],
        [reference, ref],
      ] as const) {
        out.push(
          await run(e, datasetId).then(
            () => 'accepted',
            (err: unknown) => ({
              code: (err as { code: string }).code,
              message: (err as Error).message.replaceAll(datasetId, 'DS').replace(/entry \d+/g, 'entry N'),
            }),
          ),
        );
      }
      expect(out[0], why).toEqual(out[1]);
      expect(out[0], why).not.toBe('accepted');
    };

    // Previews that are refused, with the reason.
    for (const s of [
      { kind: 'convert_unit', columnId: well, toUnit: 'kPa', mode: 'replace' },
      { kind: 'convert_unit', columnId: pressure, toUnit: 'm', mode: 'replace' },
      { kind: 'convert_unit', columnId: pressure, toUnit: 'psig', mode: 'replace' },
      { kind: 'convert_unit', columnId: pressure, toUnit: 'furlongs', mode: 'replace' },
      { kind: 'convert_unit', columnId: 'c99', toUnit: 'kPa', mode: 'replace' },
      { kind: 'filter', predicate: { column: 'c99', op: 'is_null' } },
      { kind: 'filter', predicate: { column: pressure, op: 'contains', text: '18' } },
      { kind: 'filter', predicate: { column: pressure, op: 'gt', value: 'high' } },
      { kind: 'select_columns', columnIds: [] },
      { kind: 'select_columns', columnIds: [well, well] },
    ] as StepInput[]) {
      expect((await preview(s)).ok, JSON.stringify(s)).toBe(false);
    }

    await apply('pressure to kPa', { kind: 'convert_unit', columnId: pressure, toUnit: 'kPa', mode: 'replace' });
    await apply('temperature in degC too', {
      kind: 'convert_unit',
      columnId: temperature,
      toUnit: 'degC',
      mode: 'add_column',
    });
    expect((await preview({ kind: 'convert_unit', columnId: temperature, toUnit: 'degC', mode: 'replace' })).ok).toBe(
      false,
    );
    const filter = await apply('high pressure in December', {
      kind: 'filter',
      predicate: {
        all: [
          { column: kpa, op: 'ge', value: 13000 },
          { not: { column: well, op: 'in', values: ['NS-A03'] } },
          {
            any: [
              {
                column: date,
                op: 'between',
                low: { datetime: '2025-12-01T00:00:00.000Z' },
                high: { datetime: '2025-12-15T00:00:00.000Z' },
              },
              { column: degC, op: 'lt', value: 80 },
            ],
          },
        ],
      },
    });
    await apply('a few columns', { kind: 'select_columns', columnIds: [well, date, kpa, degC] });
    // The steps reach the export: rows filtered, columns selected and converted, in order.
    for (const profile of ['csv', 'parquet'] as const) {
      const a = await native.client.awaitJob<ExportResult>(await native.client.exportData({ datasetId: nat, profile }));
      const b = await reference.awaitJob<ExportResult>(await reference.exportData({ datasetId: ref, profile }));
      expect([a.ok, b.ok], profile).toEqual([true, true]);
      expect(a.manifest.dataset, profile).toEqual({ ...b.manifest.dataset, id: nat });
      expect(a.manifest.steps.map((x) => ({ ...x, seq: 0 }))).toEqual(b.manifest.steps.map((x) => ({ ...x, seq: 0 })));
      const text = (r: ExportResult, f: string) => new TextDecoder().decode(readZip(r.bytes as Uint8Array).read(f));
      expect(text(a, 'README.txt').split('STEPS')[1]?.split('ASSUMPTIONS')[0]).toBe(
        text(b, 'README.txt').split('STEPS')[1]?.split('ASSUMPTIONS')[0],
      );
      if (profile === 'csv') expect(text(a, 'data.csv')).toBe(text(b, 'data.csv'));
    }

    await refused('edit a converted cell', (e, d) =>
      e.decide({
        kind: 'edit_cell',
        datasetId: d,
        rowId: 0,
        columnId: kpa,
        value: { value: 1 },
        reason: 'Converted value',
      }),
    );
    await refused('remove the conversion the filter uses', (e, d) => e.removeStep(d, 's1', 'No longer needed'));
    await refused('remove a step that is not there', (e, d) => e.removeStep(d, 's99', 'Not there'));
    const removed = await Promise.all([
      native.client.removeStep(nat, 's4', 'All columns again'),
      reference.removeStep(ref, 's4', 'All columns again'),
    ]);
    expect(said(removed[0])).toEqual(said(removed[1]));
    await samePair(nat, ref, 'selection removed');
    await sameOutput('selection removed');
    for (const [e, d, seq] of [
      [native.client, nat, filter[0]],
      [reference, ref, filter[1]],
    ] as const) {
      await e.decide({ kind: 'revert', seq, reason: 'Every row again' });
      void d;
    }
    await samePair(nat, ref, 'filter reverted');
    await sameOutput('filter reverted');
  });

  it('explains cells the same way: source text, parsing, history and current value', async () => {
    const explain = async (
      fixture: string,
      rowId: number,
      column: (cols: { id: string; name: string }[]) => string,
    ) => {
      const { nat, ref } = pairs.get(fixture) as { nat: string; ref: string };
      const columnId = column((await reference.getSchema(ref)).columns);
      const shape = (x: Awaited<ReturnType<EngineClient['explainCell']>>) => ({
        ...x,
        datasetId: '',
        source: { ...x.source },
        history: x.history.map(({ seq: _s, at: _a, ...rest }) => rest),
      });
      const [a, b] = [
        await native.client.explainCell(nat, rowId, columnId),
        await reference.explainCell(ref, rowId, columnId),
      ];
      expect(shape(a), `${fixture} row ${rowId} ${columnId}`).toEqual(shape(b));
      return a;
    };
    const named = (start: string) => (cols: { id: string; name: string }[]) =>
      cols.find((c) => c.name.startsWith(start))?.id as string;
    // A converted value (Pressure, converted to kPa in place): the step is in its history, with the method.
    const converted = await explain('csv_well_daily_golden.csv', 0, named('Pressure'));
    expect(converted.history.some((h) => h.action === 'step.apply' && h.method !== undefined)).toBe(true);
    // A clean value, read again from the original file.
    expect((await explain('csv_well_daily_golden.csv', 5, named('Oil'))).source.rawText).not.toBeNull();
    // A null marker, edited twice and reverted.
    await explain('csv_null_markers.csv', 1, named('Pressure'));
    // A date that did not parse, then corrected.
    expect((await explain('csv_dates_ambiguous_and_mixed.csv', 2, named('logged'))).parse.ok).toBe(false);
    // An excluded row.
    await explain('csv_duplicates_rows_and_keys.csv', 0, (cols) => cols[0]?.id as string);
  });

  it('keeps mapping templates the same way, in a store that outlives the engine', async () => {
    const golden = pairs.get('csv_well_daily_golden.csv') as { nat: string; ref: string };
    const nulls = pairs.get('csv_null_markers.csv') as { nat: string; ref: string };
    const list = async (e: EngineClient) => (await e.listMappingTemplates()).map((t) => ({ ...t, savedAt: '' }));
    const save = async (name: string, on: { nat: string; ref: string }) => {
      const [a, b] = [
        await native.client.saveMappingTemplate({ datasetId: on.nat, name }),
        await reference.saveMappingTemplate({ datasetId: on.ref, name }),
      ];
      expect({ ...a, savedAt: '' }, name).toEqual({ ...b, savedAt: '' });
    };
    const refused = async (run: (e: EngineClient, d: { nat: string; ref: string }) => Promise<unknown>) => {
      const out: unknown[] = [];
      for (const e of [native.client, reference]) {
        out.push(
          await run(e, golden).then(
            () => 'accepted',
            (err: { code: string; message: string }) => [err.code, err.message],
          ),
        );
      }
      expect(out[0]).toEqual(out[1]);
      expect(out[0]).not.toBe('accepted');
    };
    await save('  Daily wells  ', golden);
    await save('Null markers', nulls);
    await save('Daily wells', golden);
    expect(await list(native.client)).toEqual(await list(reference));
    expect((await list(native.client)).map((t) => t.name)).toEqual(['Daily wells', 'Null markers']);
    await refused((e, d) => e.saveMappingTemplate({ datasetId: e === native.client ? d.nat : d.ref, name: '   ' }));
    await refused((e, d) =>
      e.saveMappingTemplate({ datasetId: e === native.client ? d.nat : d.ref, name: 'x'.repeat(201) }),
    );
    await refused((e) => e.deleteMappingTemplate('mt_000000000000'));
    // A new engine on the same store sees the templates.
    const again = startNative(['--templates', join(native.workdir, 'mapping-templates.json')]);
    try {
      expect(await list(again.client)).toEqual(await list(native.client));
    } finally {
      stopNative(again);
    }
    const id = (await native.client.listMappingTemplates())[0]?.id as string;
    await native.client.deleteMappingTemplate(id);
    await reference.deleteMappingTemplate(id);
    expect(await list(native.client)).toEqual(await list(reference));
  });

  it('previews delimited files the same way: detection, settings, templates and refusals', async () => {
    const settle = (e: EngineClient, run: (e: EngineClient) => Promise<unknown>) =>
      run(e).then(
        (v) => v,
        (err: { code: string; message: string }) => ({ code: err.code, message: err.message }),
      );
    const same = async (label: string, run: (e: EngineClient) => Promise<unknown>, a = native.client, b = reference) =>
      expect(await settle(a, run), label).toEqual(await settle(b, run));

    // Every fixture as detected, with the mapping template both engines now hold.
    for (const name of CSV_FIXTURES) {
      await same(name, (e) => e.sniff({ kind: 'path', path: fixturePath(name) }));
    }

    // Files longer than the first MiB the preview reads: the sample stops at the last whole line,
    // a quoted field open at the cut is left out, the row count is estimated, and a character cut
    // in two leaves the encoding assumed.
    const folder = mkdtempSync(join(tmpdir(), 'tw-preview-'));
    try {
      const golden = readFileSync(fixturePath('csv_well_daily_golden.csv'), 'utf8').replace(/[^\t\n\r -~]/g, '');
      const [head, ...rows] = golden.split('\n').filter((l) => l !== '');
      const long = (n: number, tweak: (l: string, i: number) => string = (l) => l) =>
        `${[head, ...Array.from({ length: n }, (_, i) => tweak(rows[i % rows.length] as string, i))].join('\n')}\n`;
      const text = long(20_000);
      const cut = 1_048_576;
      const files: [string, string][] = [
        ['long.csv', text],
        [
          'long_ragged.csv',
          long(20_000, (l, i) =>
            i % 700 === 3 ? `${l},extra` : i % 900 === 5 ? l.split(',').slice(0, 4).join(',') : l,
          ),
        ],
        ['long_semicolon.txt', long(20_000, (l) => l.replace(/,/g, ';').replace(/\./g, ','))],
        ['long_open_quote.csv', `${text.slice(0, cut - 40)}"open${'x'.repeat(100)}\n${text.slice(cut - 40)}`],
        ['long_cut_character.csv', `${text.slice(0, cut - 1)}\u00e9${text.slice(cut - 1)}`],
        ['long_crlf.dat', text.replace(/\n/g, '\r\n')],
        ['units_row.csv', 'name,depth,rate\n,[m],(bbl/d)\nW1,100,2\nW2,200,3\n'],
        ['title_block', 'Daily report\nExported 2025-12-01\n\na;b;c\n1,5;2.000,25;3\n4,5;5;6\n'],
        ['single_quotes.csv', "x;y\n'a;b';c\n'd';e\n"],
        ['no_delimiter.csv', 'only\none\ncolumn\n'],
        // LNG is a cargo, and longitude only beside a latitude; a cargo or a voyage is an identifier.
        [
          'lng_headers.csv',
          `Cargo,LNG temperature (°C),LNG level,Long tons (t)\n${[1, 2, 3, 4, 5].map((i) => `26-${i},-159.${i},12.${i},7${i}000`).join('\n')}\n`,
        ],
        [
          'lat_lng.csv',
          `VOYAGE,site_lat,site_lng,LNG volume (m3)\n${[1, 2, 3, 4, 5].map((i) => `10${i},51.${i},-1.${i},14${i}000`).join('\n')}\n`,
        ],
        // A ship's IMO number is one too, though it repeats; what an IMO rule gives is not.
        [
          'imo.csv',
          `IMO no.,Ship IMO,CO2 by IMO factors,IMO\n${[1, 2, 1, 2, 1].map((i) => `900000${i},"900000${i}",${i}6230000,${i === 2 ? 90000 : 9000001}`).join('\n')}\n`,
        ],
        ['imo_words.csv', 'name,IMO,vessel_imo\nA,0900001,\nB,0900002,9000002\nC,,x9000002\n'],
        ['empty.csv', ''],
      ];
      for (const [name, body] of files) {
        const path = join(folder, name);
        writeFileSync(path, body);
        await same(name, (e) => e.sniff({ kind: 'path', path }));
      }
      // windows-1252 bytes in otherwise ASCII text.
      const latin = join(folder, 'latin.csv');
      writeFileSync(latin, Uint8Array.from([...Buffer.from('name,temp\nW1,20\nCaf'), 0xe9, ...Buffer.from(',21\n')]));
      await same('latin.csv', (e) => e.sniff({ kind: 'path', path: latin }));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }

    // Settings chosen in the import settings are taken as given; invalid ones are refused alike.
    const delimited = [
      'csv_well_daily_golden.csv',
      'csv_semicolon_decimalcomma_cp1252.csv',
      'tsv_utf16le_bom.tsv',
    ] as const;
    for (const name of delimited) {
      const file = { kind: 'path' as const, path: fixturePath(name) };
      const { options } = (await reference.sniff(file, { template: null })).sniff;
      if (options.format !== 'csv' && options.format !== 'tsv') throw new Error(`${name} is not delimited text`);
      const changes: Partial<typeof options.csv>[] = [
        {},
        { delimiter: ';', headerRows: 2 },
        { delimiter: '|', headerRows: 0, skipLines: 1 },
        { decimalSeparator: ',', thousandsSeparator: '.' },
        { encoding: 'windows-1252', bomLength: 0 },
        { encoding: 'utf-16le', bomLength: 0 },
        { decimalSeparator: ',', thousandsSeparator: ',' },
      ];
      for (const change of changes) {
        const chosen = { ...options, csv: { ...options.csv, ...change } };
        await same(`${name} ${JSON.stringify(change)}`, (e) => e.sniff(file, { options: chosen, template: null }));
      }
    }

    // A file sent as bytes reads as the same file on disk.
    const bytes = new Uint8Array(readFileSync(fixturePath('csv_null_markers.csv')));
    await same('upload', (e) => e.sniff({ kind: 'bytes', name: 'upload.csv', bytes }));

    // Templates: the one covering the most columns, then the newest; its changes are applied and
    // credited to it; a chosen template that does not fit, or does not exist, is refused alike.
    const goldenFile = { kind: 'path' as const, path: fixturePath('csv_well_daily_golden.csv') };
    const plain = await reference.sniff(goldenFile, { template: null });
    const columns: MappingTemplate['columns'] = plain.columns.map((c) => ({
      sourceHeader: [...c.sourceHeader],
      name: c.name,
      type: c.type.value,
      unit: c.unit.value,
      role: c.role.value,
      nullMarkers: [...c.nullMarkers.value],
      ...(c.dateFormat === undefined ? {} : { dateFormat: c.dateFormat.value }),
      ...(c.timezone === undefined ? {} : { timezone: c.timezone.value }),
    }));
    const changed = columns.map((c, i) => {
      if (i === 0) return { ...c, name: 'Well' };
      if (i === 1) return { ...c, dateFormat: 'dmy' as const, timezone: 'utc' as const };
      if (i === 2) return { ...c, role: 'measure' as const };
      if (i === 3) return { ...c, type: 'string' as const };
      if (i === 4) return { ...c, unit: 'kPa' };
      if (i === 5) return { ...c, unit: null };
      if (i === 6) return { ...c, nullMarkers: ['-999.25', 'n/a'] };
      return c;
    });
    const template = (
      id: string,
      name: string,
      savedAt: string,
      cols: MappingTemplate['columns'],
    ): MappingTemplate => ({
      id,
      name,
      savedFrom: { fileName: 'csv_well_daily_golden.csv', format: 'csv' },
      columns: cols,
      savedAt,
      savedBy: 'Prasad',
    });
    const templates = [
      template('mt_00000000000a', 'As detected', '2026-01-01T00:00:00.000Z', columns),
      template('mt_00000000000b', 'Hand made', '2026-02-01T00:00:00.000Z', changed),
      template('mt_00000000000c', 'Two columns', '2026-03-01T00:00:00.000Z', changed.slice(0, 2)),
      template('mt_00000000000d', 'Not this file', '2026-03-01T00:00:00.000Z', [
        { ...columns[0], sourceHeader: ['Nope'] } as MappingTemplate['columns'][number],
      ]),
      template(
        'mt_00000000000e',
        'Unknown unit',
        '2025-01-01T00:00:00.000Z',
        changed.map((c, i) => (i === 4 ? { ...c, unit: 'furlong' } : c)),
      ),
    ];
    const home = mkdtempSync(join(tmpdir(), 'tw-templates-'));
    const store = join(home, 'mapping-templates.json');
    writeFileSync(store, JSON.stringify({ format: 'tracewell-mapping-templates', version: 1, templates }));
    const withStore = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad', '--templates', store]);
    const lite = new EngineClient(
      inProcessTransport(
        new LocalEngine({
          appVersion: '0.1.0',
          owner: 'Prasad',
          clock: fixedClock(START),
          ids: seededIds(1),
          fs: nodeFs(),
          templates: { load: () => Promise.resolve(structuredClone(templates)), save: () => Promise.resolve() },
        }),
      ),
    );
    try {
      const choices: (string | null | undefined)[] = [
        undefined,
        null,
        'mt_00000000000a',
        'mt_00000000000c',
        'mt_00000000000d',
        'mt_00000000000e',
        'mt_ffffffffffff',
      ];
      for (const choice of choices) {
        const o = choice === undefined ? {} : { template: choice as never };
        await same(`template ${String(choice)}`, (e) => e.sniff(goldenFile, o), withStore.client, lite);
      }
      const matched = await withStore.client.sniff(goldenFile);
      expect(matched.template?.name).toBe('Hand made');
      expect(matched.columns[0]?.name).toBe('Well');
      expect(matched.columns[4]?.unit).toMatchObject({ value: 'kPa', method: 'mapping-template' });
      expect(matched.crs).toBeNull();
      const other = { kind: 'path' as const, path: fixturePath('csv_pipe_delimited.csv') };
      await same('no template fits', (e) => e.sniff(other), withStore.client, lite);

      // Imports plan themselves and choose the same template, whose changes become overrides.
      await withStore.client.newProject({ name: 'Templates', profile: { ...PROFILE } });
      await lite.newProject({ name: 'Templates', profile: { ...PROFILE } });
      for (const o of [{}, { template: null as never }, { template: 'mt_00000000000a' as never }]) {
        const nat = await withStore.client.awaitJob<DatasetSummary>(await withStore.client.importFile(goldenFile, o));
        const ref = await lite.awaitJob<DatasetSummary>(await lite.importFile(goldenFile, o));
        expect(await withStore.client.getSchema(nat.id)).toEqual(await lite.getSchema(ref.id));
        expect(digests(await allRows(withStore.client, nat.id), nat.columnCount)).toEqual(
          digests(await allRows(lite, ref.id), ref.columnCount),
        );
      }
      const audit = async (e: EngineClient) => (await e.listAudit({})).items.map(content);
      expect(await audit(withStore.client)).toEqual(await audit(lite));
    } finally {
      stopNative(withStore);
      lite.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('reads Parquet the same way: every stored type, previews, imports, checks, lineage and overrides', async () => {
    // A file of the types the readers convert differently: dates, legacy and logical timestamps of
    // every unit (local and UTC), decimals, integers past 2^53, NaN and infinities, raw and fixed
    // bytes, UUIDs, JSON and unsigned 64-bit integers. (DuckDB keeps a UTC nanosecond timestamp
    // to the microsecond, so the UTC nanosecond values here are whole microseconds.)
    const schema = [
      { name: 'root', num_children: 14 },
      { name: 'd', type: 'INT32', converted_type: 'DATE', repetition_type: 'OPTIONAL' },
      { name: 'tms', type: 'INT64', converted_type: 'TIMESTAMP_MILLIS', repetition_type: 'OPTIONAL' },
      { name: 'tus', type: 'INT64', converted_type: 'TIMESTAMP_MICROS', repetition_type: 'OPTIONAL' },
      {
        name: 'tns_local',
        type: 'INT64',
        logical_type: { type: 'TIMESTAMP', isAdjustedToUTC: false, unit: 'NANOS' },
        repetition_type: 'OPTIONAL',
      },
      {
        name: 'tns_utc',
        type: 'INT64',
        logical_type: { type: 'TIMESTAMP', isAdjustedToUTC: true, unit: 'NANOS' },
        repetition_type: 'OPTIONAL',
      },
      { name: 'dec', type: 'INT32', converted_type: 'DECIMAL', scale: 2, precision: 9, repetition_type: 'OPTIONAL' },
      { name: 'big', type: 'INT64', repetition_type: 'OPTIONAL' },
      { name: 'dbl', type: 'DOUBLE', repetition_type: 'OPTIONAL' },
      { name: 'flt', type: 'FLOAT', repetition_type: 'OPTIONAL' },
      { name: 'raw', type: 'BYTE_ARRAY', repetition_type: 'OPTIONAL' },
      { name: 'fixed', type: 'FIXED_LEN_BYTE_ARRAY', type_length: 2, repetition_type: 'OPTIONAL' },
      {
        name: 'uuid',
        type: 'FIXED_LEN_BYTE_ARRAY',
        type_length: 16,
        logical_type: { type: 'UUID' },
        repetition_type: 'OPTIONAL',
      },
      { name: 'json', type: 'BYTE_ARRAY', converted_type: 'JSON', repetition_type: 'OPTIONAL' },
      { name: 'u64', type: 'INT64', converted_type: 'UINT_64', repetition_type: 'OPTIONAL' },
    ];
    const columnData = [
      { name: 'd', data: [19000, 0, -1, null] },
      { name: 'tms', data: [1577836800123n, 0n, -1n, null] },
      { name: 'tus', data: [1577836800123456n, 1577836800123000n, -1n, null] },
      { name: 'tns_local', data: [1577836800123456789n, 1577836800000000000n, 5n, null] },
      { name: 'tns_utc', data: [1577836800123456000n, 1577836800000000000n, -1000n, null] },
      { name: 'dec', data: [12.5, -0.05, 0, null] },
      { name: 'big', data: [9007199254740993n, 5n, -9007199254740993n, null] },
      { name: 'dbl', data: [NaN, Infinity, 1.5, -0] },
      { name: 'flt', data: [1.5, 0.1, -2, null] },
      { name: 'raw', data: [new Uint8Array([104, 105]), new Uint8Array([0xff, 0x41]), new Uint8Array([]), null] },
      { name: 'fixed', data: [new Uint8Array([0, 255]), new Uint8Array([1, 2]), new Uint8Array([3, 4]), null] },
      {
        name: 'uuid',
        data: ['a8098c1a-f86e-11da-bd1a-00112444be1e', '00000000-0000-0000-0000-000000000000', null, null],
      },
      { name: 'json', data: [{ z: 1, a: [1.0, 2.5, 'x'] }, 'text', 7, null] },
      { name: 'u64', data: [18446744073709551615n, 1n, 9007199254740993n, null] },
    ];
    const folder = mkdtempSync(join(tmpdir(), 'tw-parquet-'));
    const generated = join(folder, 'types.parquet');
    writeFileSync(
      generated,
      new Uint8Array(parquetWriteBuffer({ columnData: columnData as never, schema: schema as never })),
    );
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const settle = (run: () => Promise<unknown>) =>
      run().then(
        (v) => v,
        (err: { code: string; message: string }) => ({ code: err.code, message: err.message }),
      );
    const same = async (why: string, run: (e: EngineClient) => Promise<unknown>) => {
      const [a, b] = [await settle(() => run(nat.client)), await settle(() => run(lite))];
      expect(a, why).toEqual(b);
      return a;
    };
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Parquet', profile: { ...PROFILE } });
      const files = [fixturePath('parquet_well_daily_typed.parquet'), generated];
      for (const [i, path] of files.entries()) {
        const file = { kind: 'path' as const, path };
        const id = `d${i + 1}`;
        await same(`${path}: preview`, (e) => e.sniff(file));
        await same(`${path}: preview with its settings`, async (e) =>
          e.sniff(file, { options: { format: 'parquet', parquet: { nested: 'json-text' } } }),
        );
        await same(`${path}: import`, async (e) => e.awaitJob<DatasetSummary>(await e.importFile(file)));
        await same(`${path}: schema`, (e) => e.getSchema(id));
        await same(`${path}: rows`, async (e) => allRows(e, id));
        const { columns } = await lite.getSchema(id);
        for (const c of columns) {
          for (const row of [0, 1, 2, 3]) {
            await same(`${path}: lineage of ${c.id} row ${row}`, async (e) => ({
              ...(await e.explainCell(id, row, c.id)),
              history: [],
            }));
          }
        }
        await same(`${path}: checks`, async (e) => {
          const { durationMs: _d, ...run } = await e.awaitJob<CheckSummary>(await e.runChecks(id));
          return run;
        });
        await same(`${path}: issues`, async (e) => (await e.listIssues({ datasetId: id, limit: 1000 })).items);
      }
      // Overrides read the Parquet file again, and reading settings do not apply to it.
      const override = (property: string, value: unknown, columnId?: string) => (e: EngineClient) =>
        e.decide({
          kind: 'override_detection',
          datasetId: 'd2',
          property,
          value,
          reason: 'Checked against the source system',
          ...(columnId === undefined ? {} : { columnId }),
        } as Decision);
      await same('a column read as text', async (e) => (await override('type', 'string', 'c5')(e)).map(content));
      await same('a timestamp column read as text', async (e) =>
        (await override('type', 'string', 'c3')(e)).map(content),
      );
      await same('a reading setting', async (e) => override('delimiter', ';')(e));
      await same('rows after the overrides', async (e) => allRows(e, 'd2'));
      await same('schema after the overrides', (e) => e.getSchema('d2'));
      // The project file opens to the same state in both engines.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      const { report, opened } = await openNatively(saved.bytes as Uint8Array);
      try {
        expect(report.checks.filter((c) => !c.ok)).toEqual([]);
        await sameState(opened.client, lite);
      } finally {
        stopNative(opened);
      }
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('reads JSON and JSON Lines the same way: layouts, key order, previews, imports, checks, lineage and refusals', async () => {
    // Records whose keys arrive in different orders and kinds (integer-like keys come first in
    // JavaScript), repeated keys, escapes, numbers past what a double holds, nested values, a
    // member holding the records, blank and CRLF lines, and files past the 1 MiB preview window
    // (wide records, so a few thousand of them are enough).
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `W-${i}`,
        rate: i * 1.5,
        ok: i % 2 === 0,
        tags: i % 7 === 0 ? ['a', i] : null,
        [String(i % 3)]: i,
        note: `Well test ${i}: choke changed, separator stable. `.repeat(6),
      }));
    const generated: [string, string][] = [
      [
        'keys.json',
        JSON.stringify([
          { b: 1, '2': 'two', a: 3, '1': 'one', b2: { y: 1, '0': 2 } },
          { a: 5, c: 'new' },
        ]),
      ],
      ['repeated.json', '[{"a":1,"b":2,"a":3},{"b":4}]'],
      ['escapes.json', '[{"t":"\\u0041\\n\\"q\\"\\\\/","n":1e400,"m":-0,"x":12345678901234567890,"s":"é"}]'],
      ['member.json', '{"meta":{"rows":[1,2]},"count":2,"items":[{"k":1},{"k":2,"j":[1,{"z":null}]}],"tail":true}'],
      ['single.json', '{"a": 1, "b": "x"}'],
      ['spaced.jsonl', '{"a":1}\n\n   \n{"a":2,"b":3}\r\n{"b":4}'],
      ['large.json', JSON.stringify(many(4000))],
      [
        'large.jsonl',
        many(4000)
          .map((r) => JSON.stringify(r))
          .join('\n'),
      ],
      ['large-member.json', JSON.stringify({ status: 'ok', data: many(4000) })],
      // A key first seen past the preview window is not in the plan the preview made.
      ['late-key.json', JSON.stringify([...many(4000), { id: 'W-late', late: 1 }])],
    ];
    // Files that are not records, or not JSON at all.
    const broken: [string, string][] = [
      ['not-records.json', '{\n"a": [1, 2]\n}'],
      ['not-object.json', '[{"a":1}, 5]'],
      [
        'truncated.jsonl',
        `${many(4000)
          .map((r) => JSON.stringify(r))
          .join('\n')}\n{"broken": `,
      ],
      ['truncated.json', JSON.stringify(many(4000)).slice(0, -40)],
      ['scalar-line.jsonl', '{"a":1}\n7\n'],
      ['trailing.json', '[{"a":1}] x'],
      ['bad-line.jsonl', '{"a":1}\n{"a":2,}\n'],
    ];
    const folder = mkdtempSync(join(tmpdir(), 'tw-json-'));
    for (const [name, body] of [...generated, ...broken]) writeFileSync(join(folder, name), body);
    for (const name of [
      'large.json',
      'large.jsonl',
      'large-member.json',
      'late-key.json',
      'truncated.json',
      'truncated.jsonl',
    ]) {
      expect(statSync(join(folder, name)).size, `${name} is past the preview window`).toBeGreaterThan(1 << 20);
    }
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    // Why a parser stopped is worded by the parser (the reference engine's differs between
    // browsers), so that reason is left out; where the file broke, and everything else, is compared.
    const settle = (run: () => Promise<unknown>) =>
      run().then(
        (v) => v,
        (err: { code: string; message: string; fix: string }) => {
          const parsed =
            /^(The JSON file is not valid JSON: (?:line [\d,]+: )?).*?((?: \(after [\d,]+ records\)\.)?)$/s.exec(
              err.message,
            );
          const message = err.code === 'PARSE_FAILED' && parsed !== null ? `${parsed[1]}…${parsed[2]}` : err.message;
          return { code: err.code, message, fix: err.fix };
        },
      );
    const same = async (why: string, run: (e: EngineClient) => Promise<unknown>) => {
      const [a, b] = [await settle(() => run(nat.client)), await settle(() => run(lite))];
      expect(a, why).toEqual(b);
      return a;
    };
    const json = (layout: 'array' | 'lines' | 'member', member = '') => ({
      options: { format: 'json' as const, json: { layout, member, nested: 'json-text' as const } },
    });
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'JSON', profile: { ...PROFILE } });
      const files = [
        fixturePath('json_api_wrapper_nested.json'),
        fixturePath('jsonl_well_tests_crlf.jsonl'),
        ...generated.map(([name]) => join(folder, name)),
      ];
      for (const [i, path] of files.entries()) {
        const file = { kind: 'path' as const, path };
        const id = `d${i + 1}`;
        await same(`${path}: preview`, (e) => e.sniff(file));
        await same(`${path}: import`, async (e) => e.awaitJob<DatasetSummary>(await e.importFile(file)));
        await same(`${path}: schema`, (e) => e.getSchema(id));
        await same(`${path}: rows`, async (e) => allRows(e, id));
        const { columns } = await lite.getSchema(id);
        for (const c of columns.slice(0, 8)) {
          for (const row of [0, 1]) {
            await same(`${path}: lineage of ${c.id} row ${row}`, async (e) => ({
              ...(await e.explainCell(id, row, c.id)),
              history: [],
            }));
          }
        }
        await same(`${path}: checks`, async (e) => {
          const { durationMs: _d, ...run } = await e.awaitJob<CheckSummary>(await e.runChecks(id));
          return run;
        });
        await same(`${path}: issues`, async (e) => (await e.listIssues({ datasetId: id, limit: 1000 })).items);
      }
      // A layout named in the settings is read as named, or refused when the file does not hold it.
      const api = { kind: 'path' as const, path: fixturePath('json_api_wrapper_nested.json') };
      const lines = { kind: 'path' as const, path: fixturePath('jsonl_well_tests_crlf.jsonl') };
      await same('the records member named', (e) => e.sniff(api, json('member', 'data')));
      await same('a member that is missing', (e) => e.sniff(api, json('member', 'missing')));
      await same('a member that holds no records', (e) => e.sniff(api, json('member', 'meta')));
      await same('an object read as lines', (e) => e.sniff(api, json('lines')));
      await same('lines read as an array', (e) => e.sniff(lines, json('array')));
      await same('lines read as lines', (e) => e.sniff(lines, json('lines')));
      for (const [name] of broken) {
        const file = { kind: 'path' as const, path: join(folder, name) };
        await same(`${name}: preview`, (e) => e.sniff(file));
        const refusal = await same(`${name}: import`, async (e) =>
          e.awaitJob<DatasetSummary>(await e.importFile(file)),
        );
        expect(refusal, `${name} is refused`).toMatchObject({ code: expect.any(String) });
      }
      // Overrides read the JSON file again, and reading settings do not apply to it.
      const override = (property: string, value: unknown, columnId?: string) => (e: EngineClient) =>
        e.decide({
          kind: 'override_detection',
          datasetId: 'd1',
          property,
          value,
          reason: 'Checked against the source system',
          ...(columnId === undefined ? {} : { columnId }),
        } as Decision);
      const { columns } = await lite.getSchema('d1');
      const numeric = columns.find((c) => c.type.value === 'number');
      expect(numeric, 'a number column to read as text').toBeDefined();
      await same('a column read as text', async (e) => (await override('type', 'string', numeric?.id)(e)).map(content));
      await same('a reading setting', async (e) => override('delimiter', ';')(e));
      await same('rows after the overrides', async (e) => allRows(e, 'd1'));
      await same('schema after the overrides', (e) => e.getSchema('d1'));
      // The project file opens to the same state in both engines.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      const { report, opened } = await openNatively(saved.bytes as Uint8Array);
      try {
        expect(report.checks.filter((c) => !c.ok)).toEqual([]);
        await sameState(opened.client, lite);
      } finally {
        stopNative(opened);
      }
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('reads Excel workbooks the same way: sheets, tables, headers, cell types, choices, overrides and refusals', async () => {
    // Shared strings: rich text with a phonetic guide and an escaped line break among them.
    const strings = [
      'Monthly report',
      'Well',
      'Date',
      'Rate',
      'Flag',
      '[bbl/d]',
      'W-1',
      'W-2',
      '<r><t>Ri</t></r><r><t xml:space="preserve">ch </t></r><rPh sb="0" eb="1"><t>ignored</t></rPh><r><t>W_x000D_3</t></r>',
      'A note',
      'Other',
      'Value',
    ];
    // A title merged across the table, a units row, a merged data cell, rows and cells out of
    // order or without references, booleans, errors, formulas with and without a cached result,
    // ISO dates, dates and times by number format, and a second table after a gap.
    const edge = [
      `<row r="1">${cell('A1', val(0), ' t="s"')}</row>`,
      `<row r="3">${['A3', 'B3', 'C3', 'D3'].map((r, i) => cell(r, val(i + 1), ' t="s"')).join('')}</row>`,
      `<row r="4">${cell('C4', val(5), ' t="s"')}</row>`,
      `<row r="5">${cell('A5', val(6), ' t="s"')}${cell('B5', val(45000), ' s="1"')}${cell('C5', val(1250.5))}${cell('D5', val(1), ' t="b"')}</row>`,
      `<row r="7">${cell('D7', val('#DIV/0!'), ' t="e"')}${cell('C7', `<f>C5*2</f>${val(2501)}`)}${cell('B7', val('2023-03-17T06:30:00Z'), ' t="d"')}${cell('A7', '<is><t>W_x005F_x0041_ inline</t></is>', ' t="inlineStr"')}</row>`,
      `<row r="6">${cell('A6', val(7), ' t="s"')}${cell('B6', val(45001.25), ' s="2"')}<c r="C6"><f>C5+1</f></c>${cell('D6', val('true'), ' t="b"')}</row>`,
      `<row r="8"><c t="s">${val(8)}</c><c s="1">${val(45003)}</c><c>${val('  12.5 ')}</c><c t="str">${val('maybe')}</c></row>`,
      `<row r="9">${cell('A9', val(6), ' t="s"')}${cell('B9', val(45004), ' s="1"')}${cell('C9', val(1300))}${cell('D9', val(0), ' t="b"')}</row>`,
      `<row r="10">${cell('A10', val(7), ' t="s"')}${cell('B10', val('2023-03-19'), ' t="d"')}${cell('C10', val('1e3'))}${cell('D10', val(' '), ' t="str"')}</row>`,
      `<row r="14">${cell('A14', val(10), ' t="s"')}${cell('B14', val(11), ' t="s"')}</row>`,
      `<row r="15">${cell('A15', val(9), ' t="s"')}${cell('B15', val(1))}</row>`,
      `<row r="16">${cell('A16', val(9), ' t="s"')}${cell('B16', val(2))}</row>`,
    ].join('');
    const generated: [string, Uint8Array][] = [
      [
        'edge.xlsx',
        handWorkbook(
          [
            {
              name: 'Data',
              xml: `<sheetData>${edge}</sheetData><mergeCells><mergeCell ref="A1:D1"/><mergeCell ref="A9:A10"/></mergeCells>`,
            },
          ],
          { strings, numFmts: '<numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm"/>', xfs: [0, 14, 164] },
        ),
      ],
      // A hidden sheet with a table, an empty sheet, a chart sheet, and the data on a sheet whose
      // name needs quotes in a locator and whose part is named by an escaped absolute target.
      [
        'sheets.xlsx',
        handWorkbook(
          [
            {
              name: 'Lookup',
              state: 'hidden',
              xml: `<sheetData><row r="1">${cell('A1', val(1), ' t="s"')}${cell('B1', val(3), ' t="s"')}</row><row r="2">${cell('A2', val(6), ' t="s"')}${cell('B2', val(1))}</row><row r="3">${cell('A3', val(7), ' t="s"')}${cell('B3', val(2))}</row></sheetData>`,
            },
            { name: 'Empty' },
            { name: 'Chart', chart: true },
            {
              name: "Well 'A' data",
              target: '/xl/worksheets/data%20sheet.xml',
              xml: `<sheetData><row r="2">${cell('B2', val(1), ' t="s"')}${cell('C2', val(2), ' t="s"')}</row><row r="3">${cell('B3', val(6), ' t="s"')}${cell('C3', val(45010))}</row><row r="4">${cell('B4', val(7), ' t="s"')}${cell('C4', val(45011))}</row></sheetData>`,
            },
          ],
          { date1904: true, strings },
        ),
      ],
      [
        'no-table.xlsx',
        handWorkbook(
          [{ name: 'Only', xml: `<sheetData><row r="2">${cell('B2', val(9), ' t="s"')}</row></sheetData>` }],
          { strings },
        ),
      ],
    ];
    // What is not a workbook, or a damaged one.
    const valid = handWorkbook([{ name: 'D' }]);
    const broken: [string, Uint8Array][] = [
      ['no-workbook.xlsx', writeZip([{ path: 'word/document.xml', data: new TextEncoder().encode('<document/>') }])],
      [
        'bad-xml.xlsx',
        handWorkbook([{ name: 'Bad', xml: '<sheetData><row r="1"><c r="A1"><v>1</c></row></sheetData>' }]),
      ],
      [
        'missing-string.xlsx',
        handWorkbook([{ name: 'S', xml: `<sheetData><row r="1">${cell('A1', val(99), ' t="s"')}</row></sheetData>` }], {
          strings,
        }),
      ],
      ['doctype.xlsx', handWorkbook([{ name: 'D', prolog: '<!DOCTYPE worksheet [<!ENTITY x "y">]>' }])],
      [
        'bad-reference.xlsx',
        handWorkbook([{ name: 'R', xml: `<sheetData><row r="1">${cell('A0', val(1))}</row></sheetData>` }]),
      ],
      ['truncated.xlsx', valid.slice(0, valid.length - 30)],
      ['compound-header.xls', readFileSync(fixturePath('xls_date1904.xls')).subarray(0, 512)],
    ];
    const folder = mkdtempSync(join(tmpdir(), 'tw-xlsx-'));
    for (const [name, bytes] of [...generated, ...broken]) writeFileSync(join(folder, name), bytes);
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    // Why an XML parser stopped is worded by the parser, so that reason is left out.
    const settle = (run: () => Promise<unknown>) =>
      run().then(
        (v) => v,
        (err: { code: string; message: string; fix: string }) => ({
          code: err.code,
          message: err.message.replace(/is not well-formed XML \(.*\)\.$/s, 'is not well-formed XML (…).'),
          fix: err.fix,
        }),
      );
    const same = async (why: string, run: (e: EngineClient) => Promise<unknown>) => {
      const [a, b] = [await settle(() => run(nat.client)), await settle(() => run(lite))];
      expect(a, why).toEqual(b);
      return a;
    };
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Workbooks', profile: { ...PROFILE } });
      const files = [...EXCEL_FIXTURES.map((n) => fixturePath(n)), ...generated.map(([name]) => join(folder, name))];
      for (const [i, path] of files.entries()) {
        const file = { kind: 'path' as const, path };
        const id = `d${i + 1}`;
        await same(`${path}: preview`, (e) => e.sniff(file));
        await same(`${path}: import`, async (e) => e.awaitJob<DatasetSummary>(await e.importFile(file)));
        await same(`${path}: schema`, (e) => e.getSchema(id));
        await same(`${path}: rows`, async (e) => allRows(e, id));
        const { columns } = await lite.getSchema(id);
        for (const c of columns) {
          for (const row of [0, 1, 2, 3, 4]) {
            await same(`${path}: lineage of ${c.id} row ${row}`, async (e) => ({
              ...(await e.explainCell(id, row, c.id)),
              history: [],
            }));
          }
        }
        await same(`${path}: checks`, async (e) => {
          const { durationMs: _d, ...run } = await e.awaitJob<CheckSummary>(await e.runChecks(id));
          return run;
        });
        await same(`${path}: issues`, async (e) => (await e.listIssues({ datasetId: id, limit: 1000 })).items);
      }
      for (const [name] of broken) {
        const file = { kind: 'path' as const, path: join(folder, name) };
        await same(`${name}: preview`, (e) => e.sniff(file));
        const refusal = await same(`${name}: import`, async (e) =>
          e.awaitJob<DatasetSummary>(await e.importFile(file)),
        );
        expect(refusal, `${name} is refused`).toMatchObject({ code: expect.any(String) });
      }
      // Another table or sheet chosen in the settings is read with its own header rows.
      const edgeFile = { kind: 'path' as const, path: join(folder, 'edge.xlsx') };
      const sheetsFile = { kind: 'path' as const, path: join(folder, 'sheets.xlsx') };
      const xlsx = async (file: typeof edgeFile) => {
        const o = (await lite.sniff(file)).sniff.options;
        if (o.format !== 'xlsx') throw new Error('not a workbook');
        return o;
      };
      const base = await xlsx(edgeFile);
      for (const [why, change] of [
        ['the second table', { tableIndex: 1 }],
        ['header rows given', { headerRowStart: 2, headerRowEnd: 2, dataStartRow: 4, firstCol: 0, lastCol: 2 }],
        ['a missing sheet', { sheet: 'Nope' }],
        ['impossible rows', { dataStartRow: 1 }],
        ['a column past the edge of the sheet', { lastCol: 16_384 }],
      ] as const) {
        const options = { ...base, xlsx: { ...base.xlsx, ...change } };
        await same(`edge.xlsx: ${why}`, (e) => e.sniff(edgeFile, { options }));
      }
      const sheetsBase = await xlsx(sheetsFile);
      for (const sheet of ['Lookup', 'Empty', 'Chart']) {
        const options = { ...sheetsBase, xlsx: { ...sheetsBase.xlsx, sheet, tableIndex: 0 } };
        await same(`sheets.xlsx: the sheet ${sheet}`, (e) => e.sniff(sheetsFile, { options }));
      }
      // Overrides read the workbook again with the table or sheet chosen.
      const edgeId = `d${EXCEL_FIXTURES.length + 1}`;
      const override = (property: string, value: unknown) => (e: EngineClient) =>
        e.decide({
          kind: 'override_detection',
          datasetId: edgeId,
          property,
          value,
          reason: 'Checked against the source system',
        } as Decision);
      for (const [why, property, value] of [
        ['the second table', 'tableIndex', 1],
        ['a reading setting of text files', 'delimiter', ';'],
        ['the first table again', 'tableIndex', 0],
        ['a sheet the workbook does not have', 'sheet', 'Nope'],
      ] as const) {
        await same(`override: ${why}`, async (e) => {
          const out = await override(property, value)(e);
          return out.map(content);
        });
        await same(`rows after ${why}`, async (e) => allRows(e, edgeId));
        await same(`schema after ${why}`, (e) => e.getSchema(edgeId));
      }
      // A table chosen in the import settings is imported as detected, then read with the
      // choice, which the log records as an override with its reason.
      const chosen = { options: { ...base, xlsx: { ...base.xlsx, tableIndex: 1 } } };
      await same('an import with another table chosen and no reason', async (e) =>
        e.awaitJob<DatasetSummary>(await e.importFile(edgeFile, chosen)),
      );
      const summary = await same('an import with another table chosen', async (e) =>
        e.awaitJob<DatasetSummary>(
          await e.importFile(edgeFile, { ...chosen, overrideReason: 'The second table holds the readings' }),
        ),
      );
      expect(summary).not.toHaveProperty('code');
      const chosenId = (summary as DatasetSummary).id;
      await same('the choice in the log', async (e) =>
        (await e.listAudit({ action: ['detection.override'], order: 'desc', limit: 1 })).items.map(content),
      );
      await same('rows of the chosen table', async (e) => allRows(e, chosenId));
      await same('schema of the chosen table', (e) => e.getSchema(chosenId));
      // Daily reports (D-48): the sheets of one layout read as one dataset, or a sheet alone, with
      // or without the totals rows, another sheet or table chosen, and refusals.
      const dailyFile = { kind: 'path' as const, path: fixturePath('xlsx_daily_reports_month.xlsx') };
      const daily = (await lite.sniff(dailyFile)).sniff;
      if (daily.options.format !== 'xlsx') throw new Error('not a workbook');
      const stacked = daily.options.xlsx;
      const { sheets: _sheets, totals: _totals, ...alone } = stacked;
      const { totals: _leftOut, ...kept } = stacked;
      const reports = stacked.sheets ?? [];
      for (const [why, x] of [
        ['one sheet alone', { ...alone, totals: 'leave-out' }],
        ['the totals rows kept', kept],
        ['one sheet alone with its totals row', alone],
        ['another sheet of the month', { ...stacked, sheet: '04', dataStartRow: 0 }],
        ['an empty template', { ...stacked, sheet: '06', dataStartRow: 0, sheets: ['06', ...reports] }],
        ['the summary', { ...alone, sheet: 'Summary', tableIndex: 0, dataStartRow: 0 }],
        [
          'the summary with others',
          { ...alone, sheet: 'Summary', tableIndex: 0, dataStartRow: 0, sheets: ['Summary', '01'] },
        ],
        [
          'a table the sheet does not have',
          { ...stacked, sheet: 'Summary', dataStartRow: 0, sheets: ['Summary', '01'] },
        ],
        ['header rows given', { ...stacked, headerRowStart: 4, headerRowEnd: 4, dataStartRow: 5 }],
        ['sheets without the sheet read', { ...stacked, sheets: ['02', '03'] }],
        ['one sheet named twice', { ...stacked, sheets: ['01', '01'] }],
        ['a totals setting the reader does not know', { ...stacked, totals: 'drop' }],
        ['a table index for the relayout that is not whole', { ...stacked, tableIndex: -1, dataStartRow: 0 }],
      ] as const) {
        await same(`daily reports: ${why}`, (e) =>
          e.sniff(dailyFile, { options: { format: 'xlsx', xlsx: x } as unknown as FormatOptions }),
        );
      }
      // The same choices as overrides of the imported month, each read again from the workbook.
      const dailyId = `d${EXCEL_FIXTURES.indexOf('xlsx_daily_reports_month.xlsx') + 1}`;
      const mainTable = daily.sheets?.find((s) => s.name === '04')?.defaultTable ?? 0;
      for (const [why, property, value] of [
        ['totals rows kept', 'totals', 'keep'],
        ['the first sheet alone', 'sheets', null],
        ['another sheet', 'sheet', '04'],
        ['the month again', 'sheets', reports],
        ['totals rows left out', 'totals', 'leave-out'],
        ['another table', 'tableIndex', mainTable === 0 ? 1 : 0],
        ['the report table again', 'tableIndex', mainTable],
        ['a list of one sheet', 'sheets', ['01']],
        ['a totals setting the engine does not know', 'totals', 'drop'],
      ] as const) {
        await same(`daily override: ${why}`, async (e) => {
          const out = await e.decide({
            kind: 'override_detection',
            datasetId: dailyId,
            property,
            value,
            reason: 'Checked against the field reports',
          } as Decision);
          return out.map(content);
        });
        await same(`daily rows after ${why}`, async (e) => allRows(e, dailyId));
        await same(`daily schema after ${why}`, (e) => e.getSchema(dailyId));
      }
      // Cells of later sheets and of the added column name the sheet and cell they came from.
      const { columns: dailyColumns } = await lite.getSchema(dailyId);
      for (const c of dailyColumns) {
        for (const row of [7, 20, 29]) {
          await same(`daily lineage of ${c.id} row ${row}`, async (e) => ({
            ...(await e.explainCell(dailyId, row, c.id)),
            history: [],
          }));
        }
      }
      await same('daily issues after the overrides', async (e) => {
        await e.awaitJob(await e.runChecks(dailyId));
        return (await e.listIssues({ datasetId: dailyId, limit: 1000 })).items;
      });
      // Choices made in the import preview are recorded as overrides with their reason.
      const dailySummary = await same('a month imported a sheet alone with its totals row', async (e) =>
        e.awaitJob<DatasetSummary>(
          await e.importFile(dailyFile, {
            options: { format: 'xlsx', xlsx: alone } as FormatOptions,
            overrideReason: 'Only the first day is needed',
          }),
        ),
      );
      expect(dailySummary).not.toHaveProperty('code');
      const aloneId = (dailySummary as DatasetSummary).id;
      await same('the daily choices in the log', async (e) =>
        (await e.listAudit({ action: ['detection.override'], order: 'desc', limit: 2 })).items.map(content),
      );
      await same('rows of the day read alone', async (e) => allRows(e, aloneId));
      await same('schema of the day read alone', (e) => e.getSchema(aloneId));
      // The project file opens to the same state in both engines.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      const { report, opened } = await openNatively(saved.bytes as Uint8Array);
      try {
        expect(report.checks.filter((c) => !c.ok)).toEqual([]);
        await sameState(opened.client, lite);
      } finally {
        stopNative(opened);
      }
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('overrides detection the same way: columns, reading settings, imports, templates, reverts and refusals', async () => {
    const golden = { kind: 'path' as const, path: fixturePath('csv_well_daily_golden.csv') };
    const semicolon = { kind: 'path' as const, path: fixturePath('csv_semicolon_decimalcomma_cp1252.csv') };
    // A template that renames the first column and reads pressure in kPa.
    const plain = await reference.sniff(golden, { template: null });
    const templates: MappingTemplate[] = [
      {
        id: 'mt_0000000000f1',
        name: 'Field names',
        savedFrom: { fileName: 'csv_well_daily_golden.csv', format: 'csv' },
        columns: plain.columns.map((c, i) => ({
          sourceHeader: [...c.sourceHeader],
          name: i === 0 ? 'Well' : c.name,
          type: c.type.value,
          unit: i === 4 ? 'kPa' : c.unit.value,
          role: c.role.value,
          nullMarkers: [...c.nullMarkers.value],
          ...(c.dateFormat === undefined ? {} : { dateFormat: c.dateFormat.value }),
          ...(c.timezone === undefined ? {} : { timezone: c.timezone.value }),
        })),
        savedAt: '2026-01-01T00:00:00.000Z',
        savedBy: 'Prasad',
      },
    ];
    const home = mkdtempSync(join(tmpdir(), 'tw-overrides-'));
    const store = join(home, 'mapping-templates.json');
    writeFileSync(store, JSON.stringify({ format: 'tracewell-mapping-templates', version: 1, templates }));
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad', '--templates', store]);
    const lite = new EngineClient(
      inProcessTransport(
        new LocalEngine({
          appVersion: '0.1.0',
          owner: 'Prasad',
          clock: fixedClock(START),
          ids: seededIds(1),
          fs: nodeFs(),
          templates: { load: () => Promise.resolve(structuredClone(templates)), save: () => Promise.resolve() },
        }),
      ),
    );
    const settle = (run: () => Promise<unknown>) =>
      run().then(
        (v) => v,
        (err: { code: string; message: string }) => ({ code: err.code, message: err.message }),
      );
    const each = async (run: (e: EngineClient) => Promise<unknown>) => [
      await settle(() => run(nat.client)),
      await settle(() => run(lite)),
    ];
    /** Both engines show the same project: datasets, schemas, rows, issues, health and log. */
    const agree = async (why: string) => {
      await sameState(nat.client, lite);
      for (const d of (await lite.getProject()).datasets) {
        expect(await nat.client.getSchema(d.id), `${why}: schema of ${d.id}`).toEqual(await lite.getSchema(d.id));
      }
      expect((await allAudit(nat.client)).map(content), `${why}: log`).toEqual((await allAudit(lite)).map(content));
    };
    // Entries are compared without when they were written, which each engine's clock decides.
    const timeless = (v: unknown) =>
      Array.isArray(v)
        ? v.map((x: unknown) => (typeof x === 'object' && x !== null && 'hash' in x ? content(x as AuditEntry) : x))
        : v;
    const same = async (why: string, run: (e: EngineClient) => Promise<unknown>) => {
      const [a, b] = await each(run);
      expect(timeless(a), why).toEqual(timeless(b));
      await agree(why);
      return a;
    };
    /** The same as `same`, for a change both engines must make rather than refuse. */
    const done = async (why: string, run: (e: EngineClient) => Promise<unknown>) => {
      const a = await same(why, run);
      expect(a, why).not.toHaveProperty('code');
      return a;
    };
    const imported =
      (file: typeof golden, o: ImportRequestOptions = {}) =>
      (e: EngineClient) =>
        (async () => e.awaitJob<DatasetSummary>(await e.importFile(file, o)))();
    const override =
      (
        datasetId: string,
        property: Extract<Decision, { kind: 'override_detection' }>['property'],
        value: unknown,
        columnId?: string,
        reason = 'Checked against the well file',
      ) =>
      (e: EngineClient) =>
        e.decide({
          kind: 'override_detection',
          datasetId,
          property,
          value: value as never,
          reason,
          ...(columnId === undefined ? {} : { columnId }),
        } as Decision);
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Overrides', profile: { ...PROFILE } });

      // The template that fits the file is recorded as overrides after the import.
      await done('import through a template', imported(golden));
      const fromTemplate = (await allAudit(nat.client)).filter((e) => e.action === 'detection.override');
      expect(fromTemplate.map((e) => [e.target.columnId, e.payload])).toEqual([
        ['c0', { property: 'name' }],
        ['c4', { property: 'unit' }],
      ]);
      await done('checks', async (e) => {
        const { durationMs: _d, ...run } = await e.awaitJob<CheckSummary>(await e.runChecks('d1'));
        return run;
      });

      // Column overrides change how a column is read; the rows stay, the checks run again.
      await done('name', override('d1', 'name', 'Reading time', 'c1'));
      await done('role', override('d1', 'role', 'measure', 'c2'));
      const retyped = (await done('type', override('d1', 'type', 'string', 'c3'))) as AuditEntry[];
      await done('null markers', override('d1', 'nullMarkers', ['2430.2'], 'c6'));
      await done('date format', override('d1', 'dateFormat', 'dmy', 'c1'));
      await done('time zone', override('d1', 'timezone', 'utc', 'c1'));
      await done('unit', override('d1', 'unit', 'degC', 'c5'));
      await done('no unit', override('d1', 'unit', null, 'c8'));
      await done('coordinate system', override('d1', 'crs', { code: 'EPSG:27700', source: 'user' }));
      await done('revert the type', (e) =>
        e.decide({ kind: 'revert', seq: (retyped[0] as AuditEntry).seq, reason: 'Longitude is a number' }),
      );

      // A cell's lineage lists the overrides of its column.
      for (const column of ['c1', 'c3', 'c6']) {
        const [a, b] = await each((e) => e.explainCell('d1', 3, column));
        const shape = (x: unknown) => ({
          ...(x as object),
          history: (x as { history: { at: string }[] }).history.map(({ at: _a, ...rest }) => rest),
        });
        expect(shape(a), `lineage of ${column}`).toEqual(shape(b));
        expect((a as { history: unknown[] }).history.length, column).toBeGreaterThan(0);
      }

      // Refusals give the same code and message.
      await same('unknown unit', override('d1', 'unit', 'furlong', 'c4'));
      await same('unknown type', override('d1', 'type', 'blob', 'c4'));
      await same('unknown column', override('d1', 'name', 'X', 'c99'));
      await same('unknown dataset', override('d9', 'name', 'X', 'c0'));
      await same('no reason', override('d1', 'name', 'X', 'c0', ' '));
      await same('a workbook setting', override('d1', 'sheet', 'Sheet1'));
      const excluded = (await done('exclude', (e) =>
        e.decide({ kind: 'exclude_rows', datasetId: 'd1', rows: [0], reason: 'Commissioning test' }),
      )) as AuditEntry[];
      await same('a reading setting over work', override('d1', 'delimiter', ';'));
      await done('revert the exclusion', (e) =>
        e.decide({ kind: 'revert', seq: (excluded[0] as AuditEntry).seq, reason: 'The record is real' }),
      );

      // Reading settings plan the whole file again and read it into new rows.
      await done('import a semicolon file', imported(semicolon));
      await done('checks of d2', async (e) => {
        const { durationMs: _d, ...run } = await e.awaitJob<CheckSummary>(await e.runChecks('d2'));
        return run;
      });
      await same('a decimal separator that clashes', override('d2', 'decimalSeparator', '.'));
      const decimal = (await done('decimal separator', override('d1', 'decimalSeparator', ','))) as AuditEntry[];
      await done('revert the decimal separator', (e) =>
        e.decide({ kind: 'revert', seq: (decimal[0] as AuditEntry).seq, reason: 'The file uses points' }),
      );
      await done('lines to skip', override('d2', 'skipLines', 1));
      await done('header rows', override('d2', 'headerRows', 0));
      await done('encoding', override('d2', 'encoding', 'utf-8'));
      await done('delimiter', override('d1', 'delimiter', ';'));
      await same('an invalid delimiter', override('d2', 'delimiter', ':'));

      // An import with the user's settings and column overrides records them, with the reason.
      const { options } = (await reference.sniff(semicolon, { template: null })).sniff;
      if (options.format !== 'csv') throw new Error('The semicolon fixture is not read as CSV.');
      const chosen = { ...options, csv: { ...options.csv, headerRows: 2, skipLines: 1 } };
      await same('settings without a reason', imported(semicolon, { options: chosen }));
      await same(
        'an override of a column the file lacks',
        imported(semicolon, { columnOverrides: [{ columnId: 'c99', name: 'X' }], overrideReason: 'Site names' }),
      );
      await done(
        'settings and overrides',
        imported(semicolon, {
          options: chosen,
          columnOverrides: [{ columnId: 'c0', name: 'Site', role: 'id' }],
          overrideReason: 'The export has two header rows',
        }),
      );

      // Both engines open the native engine's project file to the same state.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      const bytes = saved.bytes as Uint8Array;
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const { report, opened } = await openNatively(bytes);
      try {
        const tsReport = await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
        );
        expect(tsReport.checks.filter((c) => !c.ok)).toEqual([]);
        expect(report.checks.filter((c) => !c.ok)).toEqual([]);
        expect(report.readOnly).toBe(false);
        await sameState(opened.client, opener);
        await sameState(opened.client, nat.client);
      } finally {
        stopNative(opened);
        opener.close();
      }

      // An edit is stored in its column's storage type, so the native engine refuses a type change
      // that would store the edited column differently, rather than show the edit differently.
      await nat.client.decide({
        kind: 'edit_cell',
        datasetId: 'd3',
        rowId: 0,
        columnId: 'c0',
        value: { text: 'DE-08' },
        reason: 'Typo in the site name',
      });
      await expect(override('d3', 'type', 'number', 'c0')(nat.client)).rejects.toMatchObject({
        code: 'PROTOCOL_MISMATCH',
        message: expect.stringContaining('a column with edits'),
      });
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('saves, plans and runs recipes the same way, with the same deltas and refusals', async () => {
    const golden = pairs.get('csv_well_daily_golden.csv') as { nat: string; ref: string };
    const dates = pairs.get('csv_dates_ambiguous_and_mixed.csv') as { nat: string; ref: string };
    // The second import of the golden file (from the statistics test) is the recipe's new data.
    const second = async (e: EngineClient, first: string) =>
      (await e.getProject()).datasets
        .filter((d) => d.source.fileName === 'csv_well_daily_golden.csv' && d.id !== first)
        .at(-1)?.id as string;
    const next = { nat: await second(native.client, golden.nat), ref: await second(reference, golden.ref) };
    const strip = (r: Recipe) => ({ ...r, savedAt: '' });
    const refused = async (run: (e: EngineClient, side: 'nat' | 'ref') => Promise<unknown>) => {
      const out: unknown[] = [];
      for (const [e, side] of [
        [native.client, 'nat'],
        [reference, 'ref'],
      ] as const) {
        out.push(
          await run(e, side).then(
            () => 'accepted',
            (err: { code: string; message: string }) => [err.code, err.message],
          ),
        );
      }
      expect(out[0]).toEqual(out[1]);
      expect(out[0]).not.toBe('accepted');
    };
    const options = { name: 'Monthly wells', export: { profile: 'parquet' as const, neutralizeFormulas: false } };
    const [a, b] = [
      await native.client.saveRecipe({ datasetId: golden.nat, ...options }),
      await reference.saveRecipe({ datasetId: golden.ref, ...options }),
    ];
    expect({ ...strip(a.recipe), fileName: a.fileName }).toEqual({ ...strip(b.recipe), fileName: b.fileName });
    expect(JSON.parse(new TextDecoder().decode(a.bytes))).toEqual(a.recipe);
    const file = (r: { bytes: Uint8Array; fileName: string }) => ({
      kind: 'bytes' as const,
      bytes: r.bytes,
      name: r.fileName,
    });

    // The plan: on new data it fits; on a dataset without those columns it does not.
    const plan = async (on: { nat: string; ref: string }) => {
      const [x, y] = [await native.client.planRecipe(on.nat, file(a)), await reference.planRecipe(on.ref, file(b))];
      const shape = (pl: RecipePlan) => ({ ...pl, recipe: strip(pl.recipe), datasetId: '' });
      expect(shape(x)).toEqual(shape(y));
      return x;
    };
    expect((await plan(next)).fits).toBe(true);
    expect((await plan(dates)).fits).toBe(false);

    // Run on the new data: the same steps, checks and comparison with the baseline.
    const run = async (e: EngineClient, datasetId: string, f: ReturnType<typeof file>) =>
      e.awaitJob<RecipeRun>(await e.applyRecipe(datasetId, f, 'December figures from the historian'));
    const [x, y] = [await run(native.client, next.nat, file(a)), await run(reference, next.ref, file(b))];
    expect({ ...x, datasetId: '' }).toEqual({ ...y, datasetId: '' });
    await samePair(next.nat, next.ref, 'recipe run');
    for (const delta of [['new'], ['changed'], ['unchanged'], ['new', 'changed']] as const) {
      const list = async (e: EngineClient, datasetId: string) =>
        (await e.listIssues({ datasetId, delta: [...delta], limit: 1000 })).items.map(comparableIssue);
      expect(await list(native.client, next.nat), delta.join()).toEqual(await list(reference, next.ref));
    }
    // Saved again from the dataset it ran on: the next version.
    const again = await native.client.saveRecipe({ datasetId: next.nat, ...options });
    const againRef = await reference.saveRecipe({ datasetId: next.ref, ...options });
    expect(strip(again.recipe)).toEqual(strip(againRef.recipe));
    expect(again.recipe.version).toBe(2);

    await refused((e, side) => e.saveRecipe({ datasetId: golden[side], name: '  ', export: null }));
    await refused((e, side) =>
      e.saveRecipe({
        datasetId: golden[side],
        name: 'X',
        export: { profile: 'docx' as never, neutralizeFormulas: false },
      }),
    );
    await refused((e, side) =>
      e.planRecipe(golden[side], { kind: 'bytes', bytes: new TextEncoder().encode('{nope'), name: 'bad.twr' }),
    );
    const tampered = { ...a.recipe, name: 'Weekly wells' };
    await refused((e, side) =>
      e.planRecipe(golden[side], {
        kind: 'bytes',
        bytes: new TextEncoder().encode(JSON.stringify(tampered)),
        name: 'w.twr',
      }),
    );
    await refused(async (e, side) => run(e, dates[side], file(side === 'nat' ? a : b)));
  });

  it('saves a project file that the TypeScript engine opens with every check passing', async () => {
    // A second check run of d1: its saved results stand in for both runs when the file is opened.
    await native.client.awaitJob<CheckSummary>(await native.client.runChecks('d1'));
    const saved = await native.client.awaitJob<SaveResult>(await native.client.saveProject());
    expect(saved.fileName).toBe('Parity.twp');
    const bytes = saved.bytes as Uint8Array;
    savedByNative = bytes;
    expect(saved.size).toBe(bytes.byteLength);
    const zip = readZip(bytes);
    const manifest = JSON.parse(zip.readText('manifest.json')) as ProjectManifest;
    expect(manifest.formatVersion).toBe('0.2');
    const caches = (kind: string) => (manifest.caches ?? []).filter((c) => c.kind === kind);
    for (const kind of ['rows', 'exceptions', 'notes']) expect(caches(kind)).toHaveLength(manifest.datasets.length);
    // One issues cache per checked dataset, after the last entry that could change its issues.
    const log = await allAudit(native.client);
    const checked = new Set(log.filter((e) => e.action === 'check.run').map((e) => e.target.datasetId));
    const after = new Map<unknown, unknown>();
    for (const id of checked) {
      const last = log.filter(
        (e) =>
          e.target.datasetId === id ||
          e.action === 'project.area' ||
          (e.action === 'entry.revert' && e.target.datasetId === undefined),
      );
      after.set(id, last[last.length - 1]?.seq);
    }
    expect(after.size).toBeGreaterThan(1);
    expect(new Map(caches('issues').map((c) => [c.datasetId, c.afterSeq]))).toEqual(after);

    const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    try {
      const report = await opener.awaitJob<ProjectOpenReport>(
        await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
      );
      // Every dataset rebuilt by the TypeScript engine from the originals matches the native digests.
      expect(report.checks.filter((c) => !c.ok)).toEqual([]);
      expect(report.readOnly).toBe(false);
      const all = async (e: EngineClient) => {
        const out: AuditEntry[] = [];
        for (let offset = 0; ; offset += 500) {
          const page = await e.listAudit({ offset, limit: 500 });
          out.push(...page.items);
          if (offset + 500 >= page.total) return out;
        }
      };
      expect(await all(opener)).toEqual(await all(native.client));
    } finally {
      opener.close();
    }
  });

  it('opens a project that a build before protocol 0.50 saved, whose text of some numbers was another', async () => {
    const [made, read] = [startNative(['--fixed-clock', START, '--seed', '1']), startNative(['--seed', '2'])];
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    try {
      const project = await savedNowAndBefore050(made.client);
      for (const opener of [read.client, lite]) await opensBefore050(opener, project);
    } finally {
      stopNative(made);
      stopNative(read);
      lite.close();
    }
  });

  it('opens a project saved before the unit names of release 2026.2 as it was saved', async () => {
    const engines = [1, 2].map(() => startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']));
    const [made, read] = engines as [NativeProcess, NativeProcess];
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    try {
      const firstRegistry = new URL('../../src/units/registry-2026.1.json', import.meta.url);
      const bytes = await savedBeforeD53(made.client, readFileSync(firstRegistry, 'utf8'));
      for (const opener of [read.client, lite]) await opensAsBeforeD53(opener, bytes);
      await sameState(read.client, lite);
      const [a, b] = [(await allAudit(read.client)).map(content), (await allAudit(lite)).map(content)];
      expect(a).toEqual(b);
      const found = new Map<string, string>();
      orderDifferences(a, b, 'log', found);
      expect([...found]).toEqual([]);
    } finally {
      engines.forEach(stopNative);
      lite.close();
    }
  });

  it('opens a project whose gas step was recorded without a rounding as it was saved', async () => {
    const engines = [1, 2].map(() => startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']));
    const [made, read] = engines as [NativeProcess, NativeProcess];
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    try {
      const bytes = await savedBeforeD54(made.client);
      for (const opener of [read.client, lite]) await opensAsBeforeD54(opener, bytes);
      await sameState(read.client, lite);
      // The recipe keeps when it was saved, by each engine's own clock.
      const logged = async (e: EngineClient) =>
        (await allAudit(e)).map(
          (x) => JSON.parse(JSON.stringify(content(x)).replace(/"savedAt":"[^"]*"/, '"savedAt":""')) as unknown,
        );
      const [a, b] = [await logged(read.client), await logged(lite)];
      expect(a).toEqual(b);
      const found = new Map<string, string>();
      orderDifferences(a, b, 'log', found);
      expect([...found]).toEqual([]);
    } finally {
      engines.forEach(stopNative);
      lite.close();
    }
  });

  const allAudit = async (e: EngineClient): Promise<AuditEntry[]> => {
    const out: AuditEntry[] = [];
    for (let offset = 0; ; offset += 500) {
      const page = await e.listAudit({ offset, limit: 500 });
      out.push(...page.items);
      if (offset + 500 >= page.total) return out;
    }
  };

  /** A fresh native engine opening a project file: its open report, then the engine itself. */
  const openNatively = async (bytes: Uint8Array): Promise<{ report: ProjectOpenReport; opened: NativeProcess }> => {
    const opened = startNative(['--fixed-clock', START, '--seed', '1', '--threads', '2', '--owner', 'Prasad']);
    const report = await opened.client.awaitJob<ProjectOpenReport>(
      await opened.client.openProject({ kind: 'bytes', bytes, name: 'Parity.twp' }),
    );
    return { report, opened };
  };

  /** Everything a user sees of the datasets, issues, decisions and health, the same in both engines. */
  const sameState = async (a: EngineClient, b: EngineClient) => {
    const [pa, pb] = [await a.getProject(), await b.getProject()];
    expect(pa.projectArea).toEqual(pb.projectArea);
    const shape = (p: typeof pa) => p.datasets.map((d) => [d.id, d.rowCount, d.outputRowCount]);
    expect(shape(pa)).toEqual(shape(pb));
    // What an open found wrong with its file (TW-PRJ) is the opened project's own, compared apart.
    const issuesOf = async (e: EngineClient) =>
      (await e.listIssues({ limit: 1000 })).items.filter((i) => !i.ruleId.startsWith('TW-PRJ'));
    const [ia, ib] = [await issuesOf(a), await issuesOf(b)];
    expect(ia).toEqual(ib);
    const page = { offset: 0, limit: 1000 };
    for (const i of ia) {
      expect((await a.listOccurrences(i.id, page)).items, i.ruleId).toEqual(
        (await b.listOccurrences(i.id, page)).items,
      );
    }
    for (const d of pa.datasets) {
      expect(await a.getHealth(d.id)).toEqual(await b.getHealth(d.id));
      expect(await allRows(a, d.id), d.id).toEqual(await allRows(b, d.id));
    }
  };

  it('opens its own project file from the saved working data, with the same log and issues', async () => {
    const { report, opened } = await openNatively(savedByNative as Uint8Array);
    try {
      expect(report.checks.filter((c) => !c.ok)).toEqual([]);
      expect(report.readOnly).toBe(false);
      const detail = report.checks.find((c) => c.id === 'replay-digest')?.detail;
      expect(detail).toContain('restored from their saved working data');
      expect(detail).toContain('Their issues were restored from the saved check results.');
      // The TypeScript engine's report on the same file reads the same, but for how the datasets were rebuilt.
      const ts = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      try {
        const tsReport = await ts.awaitJob<ProjectOpenReport>(
          await ts.openProject({ kind: 'bytes', bytes: savedByNative as Uint8Array, name: 'Parity.twp' }),
        );
        const shape = (r: ProjectOpenReport) =>
          r.checks.map((c) => (c.id === 'replay-digest' ? { ...c, detail: '' } : c));
        expect(shape(report)).toEqual(shape(tsReport));
      } finally {
        ts.close();
      }
      expect(await allAudit(opened.client)).toEqual(await allAudit(native.client));
      await sameState(opened.client, native.client);
    } finally {
      stopNative(opened);
    }
  });

  it("opens the TypeScript engine's project file by importing its originals again", async () => {
    const saved = await reference.awaitJob<SaveResult>(await reference.saveProject());
    const { report, opened } = await openNatively(saved.bytes as Uint8Array);
    try {
      expect(report.checks.filter((c) => !c.ok)).toEqual([]);
      expect(report.checks.find((c) => c.id === 'replay-digest')?.detail).toContain('rebuilt from the originals');
      expect(await allAudit(opened.client)).toEqual(await allAudit(reference));
      // Replaying the reference engine's decisions, with the checks run again, ends where it did.
      await sameState(opened.client, reference);
    } finally {
      stopNative(opened);
    }
  });

  it('opens a project file with a damaged cache read-only, its data rebuilt from the original', async () => {
    const bytes = (savedByNative as Uint8Array).slice();
    const zip = readZip(bytes);
    const path = 'data/d1/rows.parquet';
    const at = new TextDecoder('latin1')
      .decode(bytes)
      .indexOf(new TextDecoder('latin1').decode(zip.read(path).subarray(0, 64)));
    expect(at).toBeGreaterThan(0);
    bytes[at + 100] = (bytes[at + 100] as number) ^ 0xff;
    const { report, opened } = await openNatively(bytes);
    try {
      expect(report.readOnly).toBe(true);
      expect(report.checks.filter((c) => !c.ok).map((c) => [c.id, c.target])).toEqual([['entry-checksum', path]]);
      expect(report.checks.find((c) => c.id === 'replay-digest')).toMatchObject({ ok: true });
      await expect(opened.client.runChecks('d1')).rejects.toMatchObject({ code: 'READ_ONLY_PROJECT' });
      await sameFindings(opened.client, bytes, 'TW-PRJ-004', report);
    } finally {
      stopNative(opened);
    }
  });

  /**
   * What an open found wrong with a project file is listed as issues of the system rule pack, one
   * per rule, as the TypeScript engine lists them when it opens the same file.
   */
  const sameFindings = async (
    opened: EngineClient,
    bytes: Uint8Array,
    ruleId: string,
    nativeReport: ProjectOpenReport,
  ) => {
    const ts = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    try {
      const report = await ts.awaitJob<ProjectOpenReport>(
        await ts.openProject({ kind: 'bytes', bytes, name: 'Parity.twp' }),
      );
      expect(report.readOnly).toBe(true);
      // The open reports agree check for check; only a passed replay says how the native engine
      // rebuilt the datasets (from its saved working data, or from the originals).
      const shape = (r: ProjectOpenReport) =>
        r.checks.map((c) => (c.id === 'replay-digest' && c.ok ? { ...c, detail: '' } : c));
      expect(shape(nativeReport)).toEqual(shape(report));
      const findings = async (e: EngineClient) =>
        (await e.listIssues({ limit: 1000 })).items.filter((i) => i.ruleId.startsWith('TW-PRJ'));
      const [a, b] = [await findings(opened), await findings(ts)];
      expect(a).toEqual(b);
      expect(a.map((i) => i.ruleId)).toContain(ruleId);
      for (const i of a) expect((await opened.listOccurrences(i.id, { offset: 0, limit: 10 })).total).toBe(0);
    } finally {
      ts.close();
    }
  };

  it('opens a project file whose original was changed read-only, with the same TW-PRJ-001 issue', async () => {
    const bytes = (savedByNative as Uint8Array).slice();
    const zip = readZip(bytes);
    const original = zip.paths().find((e) => e.startsWith('originals/')) as string;
    const content = zip.read(original);
    const at = new TextDecoder('latin1')
      .decode(bytes)
      .indexOf(new TextDecoder('latin1').decode(content.subarray(0, 64)));
    expect(at).toBeGreaterThan(0);
    bytes[at + 10] = (bytes[at + 10] as number) ^ 0x01;
    const { report, opened } = await openNatively(bytes);
    try {
      expect(report.readOnly).toBe(true);
      await sameFindings(opened.client, bytes, 'TW-PRJ-001', report);
    } finally {
      stopNative(opened);
    }
  });

  it('runs the checks again when the saved check results are damaged, and raises the same issues', async () => {
    const bytes = (savedByNative as Uint8Array).slice();
    const path = 'data/d1/issues.json';
    const latin1 = new TextDecoder('latin1');
    const text = latin1.decode(readZip(bytes).read(path));
    const at = latin1.decode(bytes).indexOf(text) + text.indexOf('"datasetId":"d1"');
    expect(at).toBeGreaterThan(0);
    bytes[at + 14] = '9'.charCodeAt(0);
    const { report, opened } = await openNatively(bytes);
    try {
      expect(report.readOnly).toBe(true);
      expect(report.checks.filter((c) => !c.ok).map((c) => [c.id, c.target])).toEqual([['entry-checksum', path]]);
      const replay = report.checks.find((c) => c.id === 'replay-digest');
      expect(replay?.ok).toBe(true);
      expect(replay?.detail).toContain('and 2 recorded check runs ran again');
      const issues = async (e: EngineClient) =>
        (await e.listIssues({ limit: 1000 })).items.filter((i) => !i.ruleId.startsWith('TW-PRJ'));
      expect(await issues(opened.client)).toEqual(await issues(native.client));
      await sameFindings(opened.client, bytes, 'TW-PRJ-004', report);
    } finally {
      stopNative(opened);
    }
  });

  it('replays the decisions with the checks run again when a dataset has no usable saved results', async () => {
    const { nat } = pairs.get('csv_duplicates_rows_and_keys.csv') as { nat: string };
    const bytes = (savedByNative as Uint8Array).slice();
    const path = `data/${nat}/issues.json`;
    const latin1 = new TextDecoder('latin1');
    const text = latin1.decode(readZip(bytes).read(path));
    const at = latin1.decode(bytes).indexOf(text) + text.indexOf('"rowCount":') + '"rowCount":'.length;
    expect(at).toBeGreaterThan(0);
    bytes[at] = '9'.charCodeAt(0);
    const { report, opened } = await openNatively(bytes);
    try {
      expect(report.checks.filter((c) => !c.ok).map((c) => [c.id, c.target])).toEqual([['entry-checksum', path]]);
      expect(report.checks.find((c) => c.id === 'replay-digest')).toMatchObject({ ok: true });
      await sameState(opened.client, native.client);
      await sameFindings(opened.client, bytes, 'TW-PRJ-004', report);
    } finally {
      stopNative(opened);
    }
  });

  it('lists the same rule packs, units, coordinate reference systems and calculation methods', async () => {
    expect(await native.client.listRulePacks()).toEqual(await reference.listRulePacks());
    expect(await native.client.listCrs()).toEqual(await reference.listCrs());
    expect(await native.client.listMethods()).toEqual(await reference.listMethods());
    for (const q of [
      undefined,
      { quantity: 'pressure_abs' as const },
      { compatibleWith: 'psia' },
      { compatibleWith: 'bbl/d', quantity: 'volume_rate' as const },
    ]) {
      expect(await native.client.listUnits(q), JSON.stringify(q)).toEqual(await reference.listUnits(q));
    }
    const refusal = async (e: EngineClient) =>
      e.listUnits({ compatibleWith: 'furlong' }).then(
        () => 'accepted',
        (err: { code: string; message: string }) => [err.code, err.message],
      );
    expect(await refusal(native.client)).toEqual(await refusal(reference));
  });

  it('runs the dataset cases of the register of calculation methods as the TypeScript engine does, to the bit', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    try {
      const register = await lite.listMethods();
      let cases = 0;
      for (const m of register.methods) {
        for (const c of m.cases) {
          if (c.kind !== 'dataset') continue;
          const [x, y] = [await runDatasetCase(nat.client, c), await runDatasetCase(lite, c)];
          checkDatasetCase(c, x);
          expect(x, `${m.id}: ${c.title}`).toEqual(y);
          cases++;
        }
      }
      expect(cases).toBe(91);
    } finally {
      stopNative(nat);
      lite.close();
    }
  });

  it('recovers unsaved work after a crash, only from an engine that has ended', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tw-recovery-'));
    const home = mkdtempSync(join(tmpdir(), 'tw-userfiles-'));
    const args = ['--fixed-clock', START, '--seed', '1', '--threads', '2', '--owner', 'Prasad', '--recovery', folder];
    const crash = async (n: NativeProcess) => {
      const gone = new Promise((r) => n.child.once('exit', r));
      n.child.kill('SIGKILL');
      await gone;
      rmSync(n.workdir, { recursive: true, force: true });
    };
    try {
      // A file on the user's disk (named by the journal) and an upload (copied into it).
      const disk = join(home, 'golden.csv');
      copyFileSync(fixturePath('csv_well_daily_golden.csv'), disk);
      const a = startNative(args);
      await a.client.newProject({ name: 'Unsaved', profile: { ...PROFILE } });
      const onDisk = { kind: 'path' as const, path: disk };
      const d1 = await a.client.awaitJob<DatasetSummary>(
        await a.client.importFile(onDisk, { preview: await reference.sniff(onDisk) }),
      );
      const upload = {
        kind: 'bytes' as const,
        bytes: readFileSync(fixturePath('csv_null_markers.csv')),
        name: 'csv_null_markers.csv',
      };
      await a.client.awaitJob<DatasetSummary>(
        await a.client.importFile(upload, { preview: await reference.sniff(upload) }),
      );
      await a.client.awaitJob<CheckSummary>(await a.client.runChecks(d1.id));
      await a.client.decide({ kind: 'exclude_rows', datasetId: d1.id, rows: [0, 1], reason: 'Commissioning rows' });
      const pressure = (await a.client.getSchema(d1.id)).columns.find((c) => c.name === 'Pressure')?.id as string;
      await a.client.awaitJob<StepResult>(
        await a.client.applyStep(
          d1.id,
          { kind: 'convert_unit', columnId: pressure, toUnit: 'kPa', mode: 'replace' },
          'Report in kPa',
        ),
      );
      const state = async (e: EngineClient) => {
        const p = await e.getProject();
        const rows = [];
        for (const d of p.datasets) rows.push(await allRows(e, d.id));
        return {
          audit: await allAudit(e),
          issues: (await e.listIssues({ limit: 1000 })).items,
          datasets: p.datasets,
          rows,
        };
      };
      const before = await state(a.client);
      // While the engine runs, its work is not offered to another.
      const watcher = startNative(args);
      expect(await watcher.client.recoveryInfo()).toBeNull();
      stopNative(watcher);
      await crash(a);

      const b = startNative(args);
      expect(await b.client.recoveryInfo()).toMatchObject({
        name: 'Unsaved',
        entries: before.audit.length,
        unsaved: before.audit.length - 1,
      });
      const report = await b.client.awaitJob<ProjectOpenReport>(await b.client.recoverProject());
      expect(report.checks.filter((c) => !c.ok)).toEqual([]);
      expect(report.readOnly).toBe(false);
      expect(await state(b.client)).toEqual(before);
      // The recovered work is the new engine's own now.
      const other = startNative(args);
      expect(await other.client.recoveryInfo()).toBeNull();
      stopNative(other);

      // If the original on disk changed, the recovered project opens read-only, saying which.
      await crash(b);
      writeFileSync(disk, 'well_id\nchanged\n');
      const c = startNative(args);
      const damaged = await c.client.awaitJob<ProjectOpenReport>(await c.client.recoverProject());
      expect(damaged.readOnly).toBe(true);
      // The changed file fails its checksum (the upload's copy does not), and the replay of it stops.
      expect(damaged.checks.filter((x) => !x.ok && x.id === 'original-checksum').map((x) => x.target)).toEqual([
        d1.source.fileId,
      ]);
      expect(await c.client.recoveryInfo()).toBeNull();
      stopNative(c);

      // Saved work is not offered; unsaved work (an import and its assumptions) can be discarded.
      const saved = startNative(args);
      await saved.client.newProject({ name: 'Saved', profile: { ...PROFILE } });
      await saved.client.awaitJob<DatasetSummary>(
        await saved.client.importFile(upload, { preview: await reference.sniff(upload) }),
      );
      await saved.client.awaitJob<SaveResult>(
        await saved.client.saveProject({ kind: 'path', path: join(folder, 'saved.twp') }),
      );
      await crash(saved);
      const unsaved = startNative(args);
      expect(await unsaved.client.recoveryInfo()).toBeNull();
      await unsaved.client.newProject({ name: 'Draft', profile: { ...PROFILE } });
      await unsaved.client.awaitJob<DatasetSummary>(
        await unsaved.client.importFile(upload, { preview: await reference.sniff(upload) }),
      );
      await crash(unsaved);
      const last = startNative(args);
      expect(await last.client.recoveryInfo()).toMatchObject({ name: 'Draft', unsaved: 2 });
      await last.client.discardRecovery();
      expect(await last.client.recoveryInfo()).toBeNull();
      stopNative(last);
    } finally {
      rmSync(folder, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('gives the members of every answer in the order the TypeScript engine gives them', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const found = new Map<string, string>();
    const both = async <T>(call: string, f: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [a, b] = [await f(nat.client), await f(lite)];
      orderDifferences(a, b, call, found);
      return [a, b];
    };
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Order', profile: { ...PROFILE } });
      await both('hello', (e) => e.hello());
      await both('listUnits', (e) => e.listUnits());
      await both('listCrs', (e) => e.listCrs());
      await both('listRulePacks', (e) => e.listRulePacks());
      await both('listMethods', (e) => e.listMethods());
      const files = [
        'csv_well_daily_golden.csv',
        'csv_latlon_swapped_out_of_range.csv',
        'xlsx_two_tables_one_sheet.xlsx',
        'json_api_wrapper_nested.json',
        'parquet_well_daily_typed.parquet',
      ] as const;
      for (const name of files) {
        const file = { kind: 'path' as const, path: fixturePath(name) };
        const at = (call: string) => `${call} (${name})`;
        await both(at('sniff'), (e) => e.sniff(file));
        const [d] = await both(at('importFile'), async (e) => e.awaitJob<DatasetSummary>(await e.importFile(file)));
        const id = d.id;
        const [schema] = await both(at('getSchema'), (e) => e.getSchema(id));
        const first = schema.columns[0]?.id as string;
        await both(at('getRows'), (e) => e.getRows({ datasetId: id, stage: 'working', offset: 0, limit: 5 }));
        for (const c of schema.columns.slice(0, 4)) {
          await both(at('getColumnStats'), (e) => e.getColumnStats(id, c.id));
          await both(at('explainCell'), (e) => e.explainCell(id, 0, c.id));
        }
        await both(at('runChecks'), async (e) => e.awaitJob<CheckSummary>(await e.runChecks(id)));
        const [issues] = await both(at('listIssues'), (e) => e.listIssues({ datasetId: id, limit: 50 }));
        for (const i of issues.items.slice(0, 3)) {
          await both(at('listOccurrences'), (e) => e.listOccurrences(i.id, { offset: 0, limit: 5 }));
        }
        await both(at('getHealth'), (e) => e.getHealth(id));
        await both(at('listExportProfiles'), (e) => e.listExportProfiles(id));
        const measured = schema.columns.find((c) => c.type.value === 'number' && c.unit.value !== null);
        const to = (await lite.listUnits({ compatibleWith: measured?.unit.value ?? 'psia' })).find(
          (u) => u.code !== measured?.unit.value,
        );
        if (measured !== undefined && to !== undefined) {
          const step: StepInput = { kind: 'convert_unit', columnId: measured.id, toUnit: to.code, mode: 'add_column' };
          await both(at('previewStep'), (e) => e.previewStep(id, step));
          await both(at('applyStep'), async (e) =>
            e.awaitJob<StepResult>(await e.applyStep(id, step, 'Unit for the report')),
          );
        }
        const kept: StepInput = { kind: 'filter', predicate: { column: first, op: 'not_null' }, label: 'Named rows' };
        await both(at('previewStep, filter'), (e) => e.previewStep(id, kept));
        await both(at('applyStep, filter'), async (e) =>
          e.awaitJob<StepResult>(await e.applyStep(id, kept, 'Rows with a name')),
        );
        await both(at('getSchema, output'), (e) => e.getSchema(id, 'output'));
        await both(at('getRows, output'), (e) => e.getRows({ datasetId: id, stage: 'output', offset: 0, limit: 5 }));
        await both(at('decide, override_detection'), (e) =>
          e.decide({
            kind: 'override_detection',
            datasetId: id,
            columnId: first,
            property: 'nullMarkers',
            value: ['n/a', '-'],
            reason: 'Checked by hand',
          }),
        );
        await both(at('decide, edit_cell'), (e) =>
          e.decide({
            kind: 'edit_cell',
            datasetId: id,
            rowId: 0,
            columnId: first,
            value: { text: '' },
            reason: 'Corrected by hand',
          }),
        );
        await both(at('explainCell, edited'), (e) => e.explainCell(id, 0, first));
        const issue = issues.items[0];
        if (issue !== undefined) {
          await both(at('decide, comment_issue'), (e) =>
            e.decide({ kind: 'comment_issue', issueId: issue.id, text: 'Checked with the field team' }),
          );
          const [accepted] = await both(at('decide, accept_issue'), (e) =>
            e.decide({ kind: 'accept_issue', issueId: issue.id, rows: 'all', reason: 'Confirmed by the operator' }),
          );
          await both(at('decide, exclude_rows'), (e) =>
            e.decide({ kind: 'exclude_rows', datasetId: id, rows: [1, 2], reason: 'Test records only' }),
          );
          await both(at('decide, revert'), (e) =>
            e.decide({ kind: 'revert', seq: accepted[0]?.seq as number, reason: 'Accepted by mistake' }),
          );
          await both(at('listIssues, decided'), (e) => e.listIssues({ datasetId: id, limit: 50 }));
        }
        await both(at('saveMappingTemplate'), (e) => e.saveMappingTemplate({ datasetId: id, name: `As ${name}` }));
        await both(at('listMappingTemplates'), (e) => e.listMappingTemplates());
        const [ra, rb] = await both(at('saveRecipe'), (e) =>
          e.saveRecipe({ datasetId: id, name: `Run ${name}`, export: { profile: 'csv', neutralizeFormulas: true } }),
        );
        // The recipe files hold the same text, but for when each engine's clock says they were saved.
        const text = (r: typeof ra) => new TextDecoder().decode(r.bytes).replace(/"savedAt": "[^"]*"/, '');
        expect(text(ra), `${name}: recipe file`).toBe(text(rb));
        await both(at('planRecipe'), (e) =>
          e.planRecipe(id, { kind: 'bytes', bytes: (e === lite ? rb : ra).bytes, name: 'run.twr' }),
        );
        await both(at('exportData'), async (e) =>
          e.awaitJob<ExportResult>(await e.exportData({ datasetId: id, profile: 'csv' })),
        );
        await both(at('removeStep'), async (e) => {
          const steps = (await e.getProject()).datasets.find((x) => x.id === id)?.steps ?? [];
          return e.removeStep(id, steps[steps.length - 1]?.id as string, 'Every row again');
        });
        await both(at('decide, place_dataset'), (e) =>
          e.decide({
            kind: 'place_dataset',
            datasetId: id,
            site: 'North Field',
            asset: 'Train 1',
            reason: 'Metered there',
          }),
        );
        await both(at('getProject'), (e) => e.getProject());
      }
      await both('decide, set_project_area', (e) =>
        e.decide({ kind: 'set_project_area', bbox: [0, 50, 10, 60], reason: 'North Sea block' }),
      );
      // A recipe run on a second copy of the first file, then the project saved and opened again.
      const again = { kind: 'path' as const, path: fixturePath(files[0]) };
      const [copy] = await both('importFile, again', async (e) =>
        e.awaitJob<DatasetSummary>(await e.importFile(again)),
      );
      const [na, nb] = await both('saveRecipe, checked', (e) =>
        e.saveRecipe({ datasetId: 'd1', name: 'Monthly', export: null }),
      );
      await both('applyRecipe', async (e) =>
        e.awaitJob<RecipeRun>(
          await e.applyRecipe(
            copy.id,
            { kind: 'bytes', bytes: (e === lite ? nb : na).bytes, name: 'monthly.twr' },
            'December figures from the historian',
          ),
        ),
      );
      await both('listIssues, compared', (e) => e.listIssues({ datasetId: copy.id, limit: 50 }));
      await both('listAudit', (e) => e.listAudit({ offset: 0, limit: 500 }));
      await both('verifyAudit', (e) => e.verifyAudit());
      const [sa, sb] = await both('saveProject', async (e) => e.awaitJob<SaveResult>(await e.saveProject()));
      await both('openProject', async (e) =>
        e.awaitJob<ProjectOpenReport>(
          await e.openProject({
            kind: 'bytes',
            bytes: (e === lite ? sb : sa).bytes as Uint8Array,
            name: 'Order.twp',
          }),
        ),
      );
      await both('getProject, opened', (e) => e.getProject());
      await both('listAudit, opened', (e) => e.listAudit({ offset: 0, limit: 500 }));
      expect([...found].map(([path, order]) => `${path}: ${order}`)).toEqual([]);
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 90_000);

  /** An answer, or the code, message and fix of the error that refused it. */
  const settled = (run: () => Promise<unknown>) =>
    run().then(
      (v) => v,
      (err: { code: string; message: string; fix: string }) => ({
        code: err.code,
        // Why a JSON parser stopped is the parser's own wording; the rest of the message is not.
        message: err.message.replace(
          /^(The GeoJSON file is not valid JSON: ).*?( \(after [\d,]+ features\)\.)?$/,
          '$1…$2',
        ),
        fix: err.fix,
      }),
    );

  /** Every answer the engines give about a dataset that a user can see, compared in full. */
  const sameDataset = async (
    a: EngineClient,
    b: EngineClient,
    id: string,
    label: string,
    found: Map<string, string>,
  ) => {
    const pair = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(a)), await settled(() => run(b))];
      expect(x, `${label}: ${what}`).toEqual(y);
      orderDifferences(x, y, `${label}: ${what}`, found);
      return [x as T, y as T];
    };
    const [schema] = await pair('schema', (e) => e.getSchema(id));
    const [rows] = await pair('rows', (e) => allRows(e, id));
    for (const c of schema.columns) {
      await pair(`statistics of ${c.name}`, (e) => e.getColumnStats(id, c.id));
      // When an entry was written is each engine's clock, which other calls also read.
      for (let r = 0; r < rows.length; r++)
        await pair(`lineage of ${c.name} row ${r}`, async (e) => {
          const l = await e.explainCell(id, r, c.id);
          return { ...l, history: l.history.map(({ at: _at, ...h }) => h) };
        });
    }
    const [issues] = await pair('issues', async (e) => (await e.listIssues({ datasetId: id, limit: 1000 })).items);
    for (const i of issues) {
      await pair(`occurrences of ${i.ruleId}`, (e) => e.listOccurrences(i.id, { offset: 0, limit: 1000 }));
    }
    await pair('health', (e) => e.getHealth(id));
    await pair('profiles', (e) => e.listExportProfiles(id));
  };

  const GEOJSON_FIXTURES = FIXTURE_NAMES.filter((n) => /\.(geojson|fgb|kml|kmz|zip|tif)$/.test(n));

  it('reads GeoJSON, FlatGeobuf, KML, Shapefile and GeoTIFF fixtures as the TypeScript engine does: preview, rows, lineage, statistics and checks', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const found = new Map<string, string>();
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'GeoJSON', profile: { ...PROFILE } });
      for (const name of GEOJSON_FIXTURES) {
        const file = { kind: 'path' as const, path: fixturePath(name) };
        const [pa, pb] = [await nat.client.sniff(file), await lite.sniff(file)];
        expect(pa, `${name}: preview`).toEqual(pb);
        orderDifferences(pa, pb, `${name}: preview`, found);
        const [da, db] = [
          await nat.client.awaitJob<DatasetSummary>(await nat.client.importFile(file)),
          await lite.awaitJob<DatasetSummary>(await lite.importFile(file)),
        ];
        expect(da, `${name}: import`).toEqual(db);
        const [ca, cb] = [
          await nat.client.awaitJob<CheckSummary>(await nat.client.runChecks(da.id)),
          await lite.awaitJob<CheckSummary>(await lite.runChecks(db.id)),
        ];
        expect({ ...ca, durationMs: 0 }, `${name}: checks`).toEqual({ ...cb, durationMs: 0 });
        await sameDataset(nat.client, lite, da.id, name, found);
      }
      const content = async (e: EngineClient) =>
        (await e.listAudit({ offset: 0, limit: 500 })).items.map(({ at: _a, prev: _p, hash: _h, ...rest }) => rest);
      expect(await content(nat.client)).toEqual(await content(lite));
      expect([...found].map(([path, order]) => `${path}: ${order}`)).toEqual([]);
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 90_000);

  it('reads unusual GeoJSON as the TypeScript engine does, and refuses what is not GeoJSON alike', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tw-geojson-'));
    const files: [string, string][] = [
      // Numbers past what a double holds, -0, repeated keys, keys that are array indices, nested
      // values, missing and null properties and geometries, and a member the reader ignores.
      [
        'numbers.geojson',
        '{"type":"FeatureCollection","features":[' +
          '{"type":"Feature","properties":{"n":1e999,"10":"ten","2":"two","a":{"b":[1,2]},"a":-0},' +
          '"geometry":{"type":"Point","coordinates":[1e999,-0],"bbox":[-0,0,1,1]}},' +
          '{"type":"Feature","properties":null,"geometry":null},' +
          '{"type":"Feature","geometry":{"coordinates":[[2,58],[2.5,58.5]],"type":"LineString","type":"MultiPoint"}},' +
          '{"type":"Feature","properties":{"n":"x"},"geometry":{"type":"Polygon","coordinates":[[[0,0],[1,1],[1,0]]]},"id":7}]}',
      ],
      [
        'feature.geojson',
        '{"properties":{"well":"A","depth":12.5},"geometry":{"coordinates":[2,58],"type":"Point"},"type":"Feature"}',
      ],
      ['geometry.geojson', '{"coordinates":[[1,2],[3,4]],"bbox":[1,2,3,4],"type":"LineString"}'],
      ['empty.geojson', '{"type":"FeatureCollection","features":[]}'],
      [
        'bom.geojson',
        '﻿{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"é":"ü"},"geometry":null}]}',
      ],
      [
        'urn.geojson',
        '{"type":"FeatureCollection","crs":{"type":"name","properties":{"name":"urn:ogc:def:crs:EPSG::27700"}},' +
          '"features":[{"type":"Feature","properties":{"id":1},"geometry":{"type":"Point","coordinates":[400000,80000]}}]}',
      ],
      [
        'crs84.geojson',
        '{"type":"FeatureCollection","crs":{"type":"name","properties":{"name":"urn:ogc:def:crs:OGC:1.3:CRS84"}},' +
          '"features":[{"type":"Feature","properties":{"id":1},"geometry":{"type":"Point","coordinates":[2,58]}}]}',
      ],
      [
        'odd-crs.geojson',
        '{"type":"FeatureCollection","crs":{"type":"link","properties":{"href":"x"}},' +
          '"features":[{"type":"Feature","properties":{"id":1},"geometry":{"type":"Point","coordinates":[2,58]}}]}',
      ],
      [
        'collection.geojson',
        '{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"geometry":"named like the column"},' +
          '"geometry":{"type":"GeometryCollection","geometries":[{"type":"Point","coordinates":[2,58]},' +
          '{"type":"GeometryCollection","geometries":[]}]}}]}',
      ],
      ['array.geojson', '[{"type":"Feature"}]'],
      ['topology.geojson', '{"type":"Topology","objects":{}}'],
      ['untyped.geojson', '{"features":[]}'],
      ['features.geojson', '{"type":"FeatureCollection","features":{"a":1}}'],
      ['broken.geojson', '{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"a":1},]}'],
      ['cut.geojson', '{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"a":1}'],
      ['blank.geojson', '   '],
    ];
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const found = new Map<string, string>();
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Unusual', profile: { ...PROFILE } });
      for (const [name, text] of files) {
        writeFileSync(join(folder, name), text);
        const file = { kind: 'path' as const, path: join(folder, name) };
        const [pa, pb] = [await settled(() => nat.client.sniff(file)), await settled(() => lite.sniff(file))];
        expect(pa, `${name}: preview`).toEqual(pb);
        orderDifferences(pa, pb, `${name}: preview`, found);
        const imported = async (e: EngineClient) => e.awaitJob<DatasetSummary>(await e.importFile(file));
        const [da, db] = [await settled(() => imported(nat.client)), await settled(() => imported(lite))];
        expect(da, `${name}: import`).toEqual(db);
        if ('code' in (db as object)) continue;
        const id = (da as DatasetSummary).id;
        const checked = async (e: EngineClient) => ({
          ...(await e.awaitJob<CheckSummary>(await e.runChecks(id))),
          durationMs: 0,
        });
        expect(await checked(nat.client), `${name}: checks`).toEqual(await checked(lite));
        await sameDataset(nat.client, lite, id, name, found);
      }
      expect([...found].map(([path, order]) => `${path}: ${order}`)).toEqual([]);
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(folder, { recursive: true, force: true });
    }
  }, 90_000);

  it('reads unusual FlatGeobuf as the TypeScript engine does, and refuses a damaged file alike', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tw-fgb-'));
    const header = (o: Partial<FgbWriteHeader>): FgbWriteHeader => ({
      name: 'unusual',
      envelope: null,
      geometryType: FGB_GEOMETRY.Unknown,
      hasZ: false,
      columns: [],
      featuresCount: 0,
      crs: null,
      ...o,
    });
    // A header whose index node size is 16, so that a spatial index (of zeros) follows it.
    const indexed = (h: FgbWriteHeader, features: FgbWriteFeature[]) => {
      const file = writeFlatGeobuf(h, features);
      const size = new DataView(file.buffer, 8, 4).getUint32(0, true);
      const view = new DataView(file.buffer, 12, size);
      const root = view.getUint32(0, true);
      const vtable = root - view.getInt32(root, true);
      view.setUint16(root + view.getUint16(vtable + 4 + 2 * 9, true), 16, true);
      const index = new Uint8Array(indexSize(features.length, 16));
      const head = file.subarray(0, 12 + size);
      return new Uint8Array([...head, ...index, ...file.subarray(12 + size)]);
    };
    const points = Array.from({ length: 30_000 }, (_, i) => ({
      geometry: { type: 'Point' as const, coordinates: [400_000 + i, 80_000 + (i % 97)] },
      properties: [`P-${i}`, i % 7 === 0 ? null : i / 4],
    }));
    const files: [string, Uint8Array][] = [
      [
        'numbers.fgb',
        writeFlatGeobuf(
          header({
            columns: [
              { name: 'n', type: FGB_COLUMN.Double },
              { name: 'big', type: FGB_COLUMN.Long },
              { name: 'raw', type: 14 as never },
              { name: 'tags', type: FGB_COLUMN.Json },
              { name: 'note', type: FGB_COLUMN.String },
            ],
            featuresCount: 3,
            crs: { org: 'EPSG', code: 4326, name: 'WGS 84' },
          }),
          [
            {
              geometry: { type: 'Point', coordinates: [Number.NaN, -0] },
              properties: [Number.NaN, (2n ** 60n) as never, 'AB', '{"a":[1,2]}', ''],
            },
            { geometry: null, properties: [-0, -(2 ** 53) + 1, null, null, 'é ü'] },
            {
              geometry: {
                type: 'LineString',
                coordinates: [
                  [1, Number.POSITIVE_INFINITY],
                  [2, 3],
                ],
              },
              properties: [Number.NEGATIVE_INFINITY, 7, null, null, null],
            },
          ],
        ),
      ],
      [
        'heights.fgb',
        writeFlatGeobuf(header({ hasZ: true, columns: [{ name: 'id', type: FGB_COLUMN.String }], featuresCount: 5 }), [
          {
            geometry: {
              type: 'LineString',
              coordinates: [
                [1, 2, 3],
                [4, 5, -6],
              ],
            },
            properties: ['a'],
          },
          { geometry: { type: 'Polygon', coordinates: [] }, properties: ['b'] },
          { geometry: { type: 'MultiPolygon', coordinates: [] }, properties: ['c'] },
          {
            geometry: {
              type: 'GeometryCollection',
              geometries: [
                { type: 'Point', coordinates: [7, 8, 9] },
                { type: 'GeometryCollection', geometries: [] },
              ],
            },
            properties: ['d'],
          },
          { geometry: { type: 'Point', coordinates: [] }, properties: ['e'] },
        ]),
      ],
      [
        'indexed.fgb',
        indexed(
          header({
            geometryType: FGB_GEOMETRY.Point,
            columns: [
              { name: 'well_id', type: FGB_COLUMN.String },
              { name: 'Depth [m]', type: FGB_COLUMN.Double },
            ],
            featuresCount: points.length,
            crs: { org: 'EPSG', code: 27700, name: 'OSGB36 / British National Grid' },
          }),
          points,
        ),
      ],
      [
        'long.fgb',
        writeFlatGeobuf(header({ columns: [{ name: 'id', type: FGB_COLUMN.String }], featuresCount: 2 }), [
          {
            geometry: {
              type: 'LineString',
              coordinates: Array.from({ length: 80_000 }, (_, i) => [i, i % 13]),
            },
            properties: ['line'],
          },
          { geometry: { type: 'Point', coordinates: [1, 2] }, properties: ['point'] },
        ]),
      ],
      ['cut.fgb', writeFlatGeobuf(header({ featuresCount: 1 }), [{ geometry: null, properties: [] }]).subarray(0, -3)],
      ['magic.fgb', new TextEncoder().encode('fgb\u0002fgb\u0000 and more')],
    ];
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const found = new Map<string, string>();
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Unusual', profile: { ...PROFILE } });
      for (const [name, bytes] of files) {
        writeFileSync(join(folder, name), bytes);
        const file = { kind: 'path' as const, path: join(folder, name) };
        const [pa, pb] = [await settled(() => nat.client.sniff(file)), await settled(() => lite.sniff(file))];
        expect(pa, `${name}: preview`).toEqual(pb);
        orderDifferences(pa, pb, `${name}: preview`, found);
        const imported = async (e: EngineClient) => e.awaitJob<DatasetSummary>(await e.importFile(file));
        const [da, db] = [await settled(() => imported(nat.client)), await settled(() => imported(lite))];
        expect(da, `${name}: import`).toEqual(db);
        if ('code' in (db as object)) continue;
        const id = (da as DatasetSummary).id;
        const checked = async (e: EngineClient) => ({
          ...(await e.awaitJob<CheckSummary>(await e.runChecks(id))),
          durationMs: 0,
        });
        expect(await checked(nat.client), `${name}: checks`).toEqual(await checked(lite));
        // Explaining every cell of the large files would read them again per cell: their rows do.
        if (bytes.length > 1 << 20)
          expect(await allRows(nat.client, id), `${name}: rows`).toEqual(await allRows(lite, id));
        else await sameDataset(nat.client, lite, id, name, found);
      }
      expect([...found].map(([path, order]) => `${path}: ${order}`)).toEqual([]);
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(folder, { recursive: true, force: true });
    }
  }, 180_000);

  it('reads unusual KML and KMZ as the TypeScript engine does, and refuses what is not KML alike', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tw-kml-'));
    const enc = (t: string) => new TextEncoder().encode(t);
    const doc = (body: string) =>
      `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2">${body}</kml>\n`;
    const utf16 = (t: string) => {
      const out = new Uint8Array(2 + 2 * t.length);
      out.set([0xff, 0xfe]);
      for (let i = 0; i < t.length; i++) new DataView(out.buffer).setUint16(2 + 2 * i, t.charCodeAt(i), true);
      return out;
    };
    const many = doc(
      `<Document>${Array.from({ length: 20_000 }, (_, i) => `<Placemark><name>P-${i}</name><ExtendedData><Data name="n"><value>${i % 97}</value></Data></ExtendedData><Point><coordinates>${(i % 360) - 180},${(i % 170) - 85}</coordinates></Point></Placemark>`).join('\n')}</Document>`,
    );
    const files: [string, Uint8Array][] = [
      [
        'shapes.kml',
        enc(
          doc(
            '<Document><Folder><name>A</name><Folder><name></name><Placemark><name>p</name><description><![CDATA[<b>x</b> & y]]></description>' +
              '<TimeSpan><begin>2020-01-01</begin></TimeSpan><ExtendedData><Data name="d"><value>  padded  </value></Data><Data name="d"><value>again</value></Data>' +
              '<SchemaData><SimpleData name="e">1e3</SimpleData></SchemaData></ExtendedData>' +
              '<MultiGeometry><Point><coordinates>1,2,3</coordinates></Point><MultiGeometry><LineString><coordinates>1,2 3,4</coordinates></LineString></MultiGeometry></MultiGeometry></Placemark>' +
              '</Folder></Folder><Placemark/><Placemark><Polygon><outerBoundaryIs><LinearRing><coordinates>\n 0,0 1,0\r\n1,1 0,0 </coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark>' +
              '<Placemark><LinearRing><coordinates>x,1e999 -0,.5 +1.,2e-1</coordinates></LinearRing></Placemark><Placemark><Point><coordinates></coordinates></Point></Placemark></Document>',
          ),
        ),
      ],
      [
        'utf16.kml',
        utf16(doc('<Placemark><name>Ünïcode ☃</name><Point><coordinates>1,2</coordinates></Point></Placemark>')),
      ],
      [
        'latin.kml',
        Uint8Array.from(
          '<?xml version="1.0" encoding="windows-1252"?><kml><Placemark><name>Grüße é</name></Placemark></kml>',
          (c) => c.charCodeAt(0),
        ),
      ],
      ['many.kml', enc(many)],
      [
        'pack.kmz',
        writeZip([
          { path: 'files/a.png', data: new Uint8Array([1, 2, 3]) },
          { path: 'sub/inner.kml', data: enc(doc('<Placemark><name>inner</name></Placemark>')) },
          {
            path: 'doc.kml',
            data: enc(doc('<Placemark><name>root</name><Point><coordinates>5,6</coordinates></Point></Placemark>')),
          },
        ]),
      ],
      ['empty.kml', enc('<kml/>')],
      ['gpx.kml', enc('<gpx><wpt lat="1" lon="2"/></gpx>')],
      ['doctype.kml', enc('<!DOCTYPE kml SYSTEM "x"><kml/>')],
      ['broken.kml', enc(doc('<Placemark><name>a</Placemark>'))],
      ['japanese.kml', enc('<?xml version="1.0" encoding="Shift_JIS"?><kml/>')],
      ['nothing.kmz', writeZip([{ path: 'readme.txt', data: enc('no KML') }])],
      ['damaged.kmz', new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3])],
    ];
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const found = new Map<string, string>();
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Unusual', profile: { ...PROFILE } });
      for (const [name, bytes] of files) {
        writeFileSync(join(folder, name), bytes);
        const file = { kind: 'path' as const, path: join(folder, name) };
        const [pa, pb] = [await settled(() => nat.client.sniff(file)), await settled(() => lite.sniff(file))];
        expect(pa, `${name}: preview`).toEqual(pb);
        orderDifferences(pa, pb, `${name}: preview`, found);
        const imported = async (e: EngineClient) => e.awaitJob<DatasetSummary>(await e.importFile(file));
        const [da, db] = [await settled(() => imported(nat.client)), await settled(() => imported(lite))];
        expect(da, `${name}: import`).toEqual(db);
        if ('code' in (db as object)) continue;
        const id = (da as DatasetSummary).id;
        const checked = async (e: EngineClient) => ({
          ...(await e.awaitJob<CheckSummary>(await e.runChecks(id))),
          durationMs: 0,
        });
        expect(await checked(nat.client), `${name}: checks`).toEqual(await checked(lite));
        if (bytes.length > 1 << 20)
          expect(await allRows(nat.client, id), `${name}: rows`).toEqual(await allRows(lite, id));
        else await sameDataset(nat.client, lite, id, name, found);
      }
      expect([...found].map(([path, order]) => `${path}: ${order}`)).toEqual([]);
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(folder, { recursive: true, force: true });
    }
  }, 180_000);

  it('reads zipped Shapefiles as the TypeScript engine does, its own exports included, and refuses others alike', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tw-shp-'));
    const enc = (t: string) => new TextEncoder().encode(t);
    /** A .shp of point records, the last `cut` bytes taken off. */
    const shp = (points: number[][], cut = 0) => {
      const length = 100 + 28 * points.length;
      const out = new Uint8Array(length);
      const v = new DataView(out.buffer);
      v.setInt32(0, 9994, false);
      v.setInt32(24, length / 2, false);
      v.setInt32(28, 1000, true);
      v.setInt32(32, 1, true);
      points.forEach((p, i) => {
        v.setInt32(100 + 28 * i, i + 1, false);
        v.setInt32(104 + 28 * i, 10, false);
        v.setInt32(108 + 28 * i, 1, true);
        v.setFloat64(112 + 28 * i, p[0] as number, true);
        v.setFloat64(120 + 28 * i, p[1] as number, true);
      });
      return out.subarray(0, length - cut);
    };
    /** A .dbf of one character field. */
    const dbf = (values: string[]) => {
      const header = 32 + 32 + 1;
      const out = new Uint8Array(header + values.length * 9 + 1).fill(0x20, header);
      const v = new DataView(out.buffer);
      out[0] = 3;
      v.setUint32(4, values.length, true);
      v.setUint16(8, header, true);
      v.setUint16(10, 9, true);
      out.set(enc('NAME'), 32);
      out[43] = 0x43;
      out[48] = 8;
      out[header - 1] = 0x0d;
      values.forEach((t, i) => out.set(enc(t), header + 9 * i + 1));
      return out;
    };
    const files: [string, Uint8Array][] = [
      [
        'more-records.zip',
        writeZip([
          {
            path: 'a.shp',
            data: shp([
              [1, 2],
              [Number.NaN, -0],
            ]),
          },
          { path: 'A.dbf', data: dbf(['one', 'two', 'three']) },
          { path: 'a.prj', data: enc('GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984"]]') },
        ]),
      ],
      ['bare.shp', shp([[1, 2]])],
      ['no-shp.zip', writeZip([{ path: 'a.dbf', data: dbf(['x']) }])],
      ['damaged.zip', new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 9, 9])],
      [
        'cpg.zip',
        writeZip([
          { path: 'a.shp', data: shp([[1, 2]]) },
          { path: 'a.dbf', data: dbf(['x']) },
          { path: 'a.cpg', data: enc('Big5') },
        ]),
      ],
      ['cut.zip', writeZip([{ path: 'a.shp', data: shp([[1, 2]], 5) }])],
    ];
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const found = new Map<string, string>();
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Shapefiles', profile: { ...PROFILE } });
      // The Shapefile packages both engines export from the spatial fixtures, read back.
      for (const name of [
        'geojson_wells_points_wgs84.geojson',
        'geojson_legacy_crs_27700.geojson',
        'kml_wells_folders_extended.kml',
      ] as const) {
        const file = { kind: 'path' as const, path: fixturePath(name) };
        for (const e of [nat.client, lite]) {
          const d = await e.awaitJob<DatasetSummary>(await e.importFile(file));
          const r = await settled(async () =>
            e.awaitJob<ExportResult>(await e.exportData({ datasetId: d.id, profile: 'shapefile' })),
          );
          if ('code' in (r as object)) continue;
          files.push([`${name}-${e === lite ? 'lite' : 'native'}.zip`, (r as ExportResult).bytes as Uint8Array]);
        }
      }
      expect(files.filter(([n]) => n.endsWith('-lite.zip')).length).toBeGreaterThan(0);
      for (const [name, bytes] of files) {
        writeFileSync(join(folder, name), bytes);
        const file = { kind: 'path' as const, path: join(folder, name) };
        const [pa, pb] = [await settled(() => nat.client.sniff(file)), await settled(() => lite.sniff(file))];
        expect(pa, `${name}: preview`).toEqual(pb);
        orderDifferences(pa, pb, `${name}: preview`, found);
        const imported = async (e: EngineClient) => e.awaitJob<DatasetSummary>(await e.importFile(file));
        const [da, db] = [await settled(() => imported(nat.client)), await settled(() => imported(lite))];
        expect(da, `${name}: import`).toEqual(db);
        if ('code' in (db as object)) continue;
        const id = (da as DatasetSummary).id;
        const checked = async (e: EngineClient) => ({
          ...(await e.awaitJob<CheckSummary>(await e.runChecks(id))),
          durationMs: 0,
        });
        expect(await checked(nat.client), `${name}: checks`).toEqual(await checked(lite));
        await sameDataset(nat.client, lite, id, name, found);
      }
      expect([...found].map(([path, order]) => `${path}: ${order}`)).toEqual([]);
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(folder, { recursive: true, force: true });
    }
  }, 180_000);

  it('reads GeoPackages as the TypeScript engine does, its own exports included, and refuses others alike', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tw-gpkg-'));
    const header = (srs: GpkgSrs[], srsId: number) => ({
      table: 'data',
      identifier: 'Wells',
      lastChange: '2026-11-01T00:00:00.000Z',
      srs,
      srsId,
      fidColumn: 'fid',
      geometryColumn: 'geom',
      geometryType: 'POINT',
      z: 0 as const,
      extent: [1, 2, 3, 4] as const,
      columns: [
        { name: 'name', type: 'TEXT' },
        { name: 'depth', type: 'REAL' },
        { name: 'active', type: 'BOOLEAN' },
      ],
      features: 2,
    });
    const features = [
      { geometry: { type: 'Point' as const, coordinates: [1, 2] }, z: false, values: ['A', 12.5, 1n] },
      { geometry: null, z: false, values: ['B', 7n, 0n] },
    ];
    const wgs84: GpkgSrs = {
      id: 4326,
      name: 'WGS 84 geodetic',
      organization: 'EPSG',
      code: 4326,
      definition: 'GEOGCS["WGS 84"]',
      description: null,
    };
    const broken = writeGeoPackage(header([...GPKG_UNDEFINED_SRS, wgs84], 4326), features);
    const blob = gpkgGeometry({ type: 'Point', coordinates: [1, 2] }, 4326, false);
    for (let i = broken.length - blob.length; i >= 0; i--) {
      if (blob.every((b, k) => broken[i + k] === b)) {
        broken[i + 8] = 9;
        break;
      }
    }
    const contents =
      'CREATE TABLE gpkg_contents (table_name TEXT NOT NULL PRIMARY KEY, data_type TEXT NOT NULL, identifier TEXT UNIQUE, srs_id INTEGER)';
    const files: [string, Uint8Array][] = [
      ['undefined.gpkg', writeGeoPackage(header([...GPKG_UNDEFINED_SRS], 0), features)],
      [
        'attributes.gpkg',
        writeSqlite({ applicationId: 0x47504b47, userVersion: 10200 }, [
          { name: 'gpkg_contents', sql: contents, rows: [[1n, ['owners', 'attributes', 'Owners', null]]] },
          {
            name: 'owners',
            sql: 'CREATE TABLE owners (id INTEGER PRIMARY KEY, name TEXT, share REAL)',
            rows: [
              [4n, [null, 'Brent Energy', 0.5]],
              [9n, [null, 'Forties Oil', 1n]],
            ],
          },
        ]),
      ],
      [
        'plain.sqlite',
        writeSqlite({ applicationId: 0, userVersion: 0 }, [{ name: 't', sql: 'CREATE TABLE t (a)', rows: [] }]),
      ],
      ['damaged.gpkg', fixtureBytes('gpkg_wells_points_wgs84.gpkg').slice(0, 5000)],
      ['broken-geometry.gpkg', broken],
    ];
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const found = new Map<string, string>();
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'GeoPackages', profile: { ...PROFILE } });
      // The GeoPackages both engines export from the spatial fixtures, read back.
      for (const name of [
        'geojson_wells_points_wgs84.geojson',
        'geojson_mixed_geometry_nested_props.geojson',
        'shp_licence_blocks_bng.zip',
      ] as const) {
        const file = { kind: 'path' as const, path: fixturePath(name) };
        for (const e of [nat.client, lite]) {
          const d = await e.awaitJob<DatasetSummary>(await e.importFile(file));
          const r = await settled(async () =>
            e.awaitJob<ExportResult>(await e.exportData({ datasetId: d.id, profile: 'geopackage' })),
          );
          if ('code' in (r as object)) continue;
          const gpkg = readZip((r as ExportResult).bytes as Uint8Array).read('data.gpkg');
          files.push([`${name}-${e === lite ? 'lite' : 'native'}.gpkg`, gpkg]);
        }
      }
      expect(files.filter(([n]) => n.endsWith('-lite.gpkg')).length).toBe(3);
      for (const [name, bytes] of files) {
        writeFileSync(join(folder, name), bytes);
        const file = { kind: 'path' as const, path: join(folder, name) };
        const [pa, pb] = [await settled(() => nat.client.sniff(file)), await settled(() => lite.sniff(file))];
        expect(pa, `${name}: preview`).toEqual(pb);
        orderDifferences(pa, pb, `${name}: preview`, found);
        const imported = async (e: EngineClient) => e.awaitJob<DatasetSummary>(await e.importFile(file));
        const [da, db] = [await settled(() => imported(nat.client)), await settled(() => imported(lite))];
        expect(da, `${name}: import`).toEqual(db);
        if ('code' in (db as object)) continue;
        const id = (da as DatasetSummary).id;
        const checked = async (e: EngineClient) => ({
          ...(await e.awaitJob<CheckSummary>(await e.runChecks(id))),
          durationMs: 0,
        });
        expect(await checked(nat.client), `${name}: checks`).toEqual(await checked(lite));
        await sameDataset(nat.client, lite, id, name, found);
      }
      expect([...found].map(([path, order]) => `${path}: ${order}`)).toEqual([]);
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(folder, { recursive: true, force: true });
    }
  }, 180_000);

  it('reads GeoTIFFs as the TypeScript engine does, an overview when chosen, and refuses others alike', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tw-tiff-'));
    const wgs84 = geoKeys({ model: 2, raster: 1, geographic: 4326, citation: 'WGS 84' });
    // A 5 x 4 float plume over a no-data background, in WGS 84 at 0.001 degree cells.
    const plume: TiffImageSpec = {
      width: 5,
      height: 4,
      kind: 'float',
      bits: 32,
      value: (r, c) => (r === 0 || c === 4 ? -9999 : r * 10 + c + 0.5),
      tags: { ...tiePoint(0, 0, 10, 50, 0.001, 0.001), ...wgs84, 42113: '-9999' },
    };
    const full: TiffImageSpec = {
      ...plume,
      width: 8,
      height: 6,
      tile: [16, 16],
      compression: 8,
      value: (r, c) => r * 8 + c,
    };
    const overview: TiffImageSpec = {
      ...full,
      width: 4,
      height: 3,
      subfile: 1,
      tags: {},
      value: (r, c) => 100 + r * 4 + c,
    };
    const mask: TiffImageSpec = { width: 8, height: 6, value: () => 1, subfile: 4 };
    const loop = writeTiff([plume]);
    const first = new DataView(loop.buffer).getUint32(4, true);
    const entries = new DataView(loop.buffer).getUint16(first, true);
    new DataView(loop.buffer).setUint32(first + 2 + entries * 12, first, true);
    const big = 2n ** 60n + 1n;
    const files: [string, Uint8Array][] = [
      ['plume.tif', writeTiff([plume])],
      [
        'plume-lzw-tiles-be.tif',
        writeTiff([{ ...plume, compression: 5, predictor: 3, tile: [16, 16] }], { le: false }),
      ],
      [
        'plume-deflate-bigtiff.tif',
        writeTiff([{ ...plume, compression: 8, predictor: 3, rowsPerStrip: 3 }], { big: true }),
      ],
      ['plume-packbits.tif', writeTiff([{ ...plume, compression: 32773, rowsPerStrip: 1 }])],
      ['cog.tif', writeTiff([full, mask, overview])],
      [
        'planar-utm.tif',
        writeTiff(
          [
            {
              width: 7,
              height: 3,
              bands: 3,
              kind: 'uint',
              bits: 16,
              planar: 2,
              compression: 32773,
              value: (r, c, b) => 60_000 - r * 700 - c * 3 - b,
              tags: {
                ...tiePoint(0, 0, 500_000, 6_000_000, 30, 30),
                ...geoKeys({ model: 1, raster: 2, projected: 32631 }),
              },
            },
          ],
          { le: false },
        ),
      ],
      [
        'int8-predictor.tif',
        writeTiff(
          [
            {
              width: 6,
              height: 2,
              kind: 'int',
              bits: 8,
              compression: 5,
              predictor: 2,
              value: (r, c) => c * 20 - 60 - r,
            },
          ],
          {
            le: false,
          },
        ),
      ],
      [
        'int64.tif',
        writeTiff([
          {
            width: 2,
            height: 1,
            bands: 2,
            kind: 'int',
            bits: 64,
            value: (_, c, b) => (b === 0 ? (c === 0 ? -big : 5n) : 7n),
          },
        ]),
      ],
      [
        'nibbles.tif',
        writeTiff([{ width: 11, height: 2, bits: 4, compression: 5, value: (r, c) => (r * 5 + c) % 16 }]),
      ],
      [
        'matrix.tif',
        writeTiff([
          {
            width: 2,
            height: 2,
            value: () => 1,
            tags: {
              34264: { type: 12, values: [2, 1, 0, 100, -1, -3, 0, 200, 0, 0, 0, 0, 0, 0, 0, 1] },
              ...geoKeys({ model: 1, projected: 27700 }),
            },
          },
        ]),
      ],
      ['plain.tif', writeTiff([{ width: 3, height: 2, value: (r, c) => r + c }])],
      [
        'gcps.tif',
        writeTiff([
          {
            width: 2,
            height: 2,
            value: () => 1,
            tags: { 33922: { type: 12, values: [0, 0, 0, 1, 2, 0, 1, 1, 0, 3, 4, 0] } },
          },
        ]),
      ],
      [
        'user-crs.tif',
        writeTiff([
          {
            width: 2,
            height: 1,
            value: () => 1,
            tags: { ...tiePoint(0, 0, 0, 0, 1, 1), ...geoKeys({ model: 1, projected: 32767, citation: 'Local grid' }) },
          },
        ]),
      ],
      [
        'whole-floats.tif',
        writeTiff([
          { ...plume, value: (r, c) => (r === 0 ? -9999 : r * 100 + c), tags: { ...plume.tags, 42113: ' -9999 ' } },
        ]),
      ],
      [
        'missing-tile.tif',
        writeTiff([{ ...plume, width: 20, height: 20, tile: [16, 16], missing: [1], value: () => 1 }]),
      ],
      [
        'missing-zero.tif',
        writeTiff([{ width: 20, height: 18, tile: [16, 16], missing: [2], value: (r) => r + 1, compression: 8 }]),
      ],
      [
        'nan.tif',
        writeTiff([
          {
            width: 3,
            height: 1,
            bands: 2,
            kind: 'float',
            bits: 32,
            value: (_, c, b) =>
              [
                [NaN, -1],
                [Infinity, NaN],
                [-1, 2],
              ][c]?.[b] ?? 0,
            tags: { 42113: ' -1 ' },
          },
        ]),
      ],
      ['nodata-text.tif', writeTiff([{ width: 2, height: 1, value: (_, c) => c, tags: { 42113: 'abc' } }])],
      ['jpeg.tif', writeTiff([{ ...plume, compression: 7 }])],
      ['zstd.tif', writeTiff([{ ...plume, compression: 50000 }])],
      [
        'complex.tif',
        writeTiff([
          { width: 1, height: 1, kind: 'float', bits: 32, value: () => 1, tags: { 339: { type: 3, values: [6] } } },
        ]),
      ],
      ['damaged-lzw.tif', writeTiff([{ ...plume, compression: 5, damage: (_, b) => b.subarray(0, 3) }])],
      [
        'damaged-deflate.tif',
        writeTiff([{ ...plume, compression: 8, damage: () => Uint8Array.from([0x78, 0x9c, 0xff, 0xff]) }]),
      ],
      ['truncated.tif', writeTiff([plume]).subarray(0, 12)],
      ['loop.tif', loop],
      ['fraction.tif', writeTiff([{ ...plume, tags: { ...plume.tags, 256: { type: 12, values: [5.5] } } }])],
      ['too-wide.tif', writeTiff([{ width: 70_000, height: 1, value: () => 1, compression: 8 }])],
    ];
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const found = new Map<string, string>();
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'GeoTIFFs', profile: { ...PROFILE } });
      const same = async (name: string, file: { kind: 'path'; path: string }, preview?: ImportPreview) => {
        const sniffed = (e: EngineClient) =>
          preview === undefined ? e.sniff(file) : e.sniff(file, { options: preview.sniff.options });
        const [pa, pb] = [await settled(() => sniffed(nat.client)), await settled(() => sniffed(lite))];
        expect(pa, `${name}: preview`).toEqual(pb);
        orderDifferences(pa, pb, `${name}: preview`, found);
        const imported = async (e: EngineClient) =>
          e.awaitJob<DatasetSummary>(
            await e.importFile(file, 'code' in (pb as object) ? {} : { preview: pb as ImportPreview }),
          );
        const [da, db] = [await settled(() => imported(nat.client)), await settled(() => imported(lite))];
        expect(da, `${name}: import`).toEqual(db);
        if ('code' in (db as object)) return db;
        const id = (da as DatasetSummary).id;
        const checked = async (e: EngineClient) => ({
          ...(await e.awaitJob<CheckSummary>(await e.runChecks(id))),
          durationMs: 0,
        });
        expect(await checked(nat.client), `${name}: checks`).toEqual(await checked(lite));
        await sameDataset(nat.client, lite, id, name, found);
        return db;
      };
      const outcomes: string[] = [];
      for (const [name, bytes] of files) {
        writeFileSync(join(folder, name), bytes);
        const outcome = await same(name, { kind: 'path', path: join(folder, name) });
        outcomes.push(`${name}: ${'code' in (outcome as object) ? (outcome as { code: string }).code : 'imported'}`);
      }
      expect(outcomes.filter((o) => !o.endsWith('imported'))).toEqual([
        'jpeg.tif: FORMAT_UNSUPPORTED',
        'zstd.tif: FORMAT_UNSUPPORTED',
        'complex.tif: PARSE_FAILED',
        'damaged-lzw.tif: PARSE_FAILED',
        'damaged-deflate.tif: PARSE_FAILED',
        'truncated.tif: PARSE_FAILED',
        'loop.tif: PARSE_FAILED',
        'fraction.tif: PARSE_FAILED',
        'too-wide.tif: FORMAT_UNSUPPORTED',
      ]);
      // The overview chosen in the settings, and an image the file does not hold.
      const cog = { kind: 'path' as const, path: join(folder, 'cog.tif') };
      const chosen = await lite.sniff(cog, { options: { format: 'geotiff', geotiff: { image: 1 } } });
      expect(chosen.sniff.detections['image']).toMatchObject({ value: 1, source: 'user' });
      await same('cog.tif, overview 1', cog, chosen);
      const noImage = (e: EngineClient) =>
        settled(() => e.sniff(cog, { options: { format: 'geotiff', geotiff: { image: 2 } } }));
      const [ma, mb] = [await noImage(nat.client), await noImage(lite)];
      expect(ma, 'cog.tif, image 2').toEqual(mb);
      expect(mb).toMatchObject({ code: 'INVALID_INPUT' });
      // A full resolution past the limits is left for its largest overview within them.
      writeFileSync(
        join(folder, 'wide.tif'),
        writeTiff([
          { width: 70_000, height: 1, value: () => 1, compression: 8 },
          { width: 35_000, height: 1, value: (_, c) => c % 7, compression: 5, subfile: 1 },
        ]),
      );
      const wide = { kind: 'path' as const, path: join(folder, 'wide.tif') };
      const [wa, wb] = [await nat.client.sniff(wide), await lite.sniff(wide)];
      expect(wa, 'wide.tif: preview').toEqual(wb);
      expect(wb.sniff.options).toEqual({ format: 'geotiff', geotiff: { image: 1 } });
      const [ia, ib] = [
        await nat.client.awaitJob<DatasetSummary>(await nat.client.importFile(wide)),
        await lite.awaitJob<DatasetSummary>(await lite.importFile(wide)),
      ];
      expect(ia, 'wide.tif: import').toEqual(ib);
      expect(ib.rowCount).toBe(35_000);
      const window = (e: EngineClient) => e.getRows({ datasetId: ib.id, stage: 'working', offset: 34_990, limit: 10 });
      expect(await window(nat.client), 'wide.tif: the last rows').toEqual(await window(lite));
      expect([...found].map(([path, order]) => `${path}: ${order}`)).toEqual([]);
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(folder, { recursive: true, force: true });
    }
  }, 300_000);

  it('keeps, edits, refuses, reverts and reopens the methane technology library as the TypeScript engine does', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const set = (id: unknown, technology: unknown, reason = 'Per the provider test report') =>
      ({ kind: 'set_technology', id, technology, reason }) as Decision;
    const library = async (e: EngineClient) => (await e.getProject()).methane;
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Methane', profile: { ...PROFILE } });
      const [start] = await both('the built-in library', library);
      const order = new Map<string, string>();
      orderDifferences(start, await library(lite), 'methane', order);
      expect([...order.values()]).toEqual([]);
      const lidar: Record<string, unknown> = { ...start.technologies[1] };
      const drone = {
        ...lidar,
        id: 'drone-tdlas',
        name: '  Drone, laser absorption ',
        platform: 'drone',
        detectionThreshold: { low: 0.1, high: 0.5 },
        quantificationUncertainty: 40,
        references: [' Provider test report TR-12 '],
        note: ' ',
      };
      const [edit] = await both('edit', async (e) =>
        (await e.decide(set('aerial-lidar', { ...lidar, detectionThreshold: { low: 0.6, high: 2 } }))).map(content),
      );
      expect(edit?.[0]?.action).toBe('project.technology');
      await both('add', async (e) => (await e.decide(set('drone-tdlas', drone, 'New provider'))).map(content));
      await both('remove', async (e) =>
        (await e.decide(set('satellite-multispectral', null, 'Not used here'))).map(content),
      );
      await both('put back', async (e) =>
        (await e.decide(set('satellite-multispectral', start.technologies[3], 'Needed after all'))).map(content),
      );
      await both('edited library', library);
      for (const [what, d] of [
        ['bad ID', set('Aerial', lidar)],
        ['ID not text', set(7, lidar)],
        ['not an object', set('aerial-lidar', 'LiDAR')],
        ['missing technology', { kind: 'set_technology', id: 'aerial-lidar', reason: 'Per the report' }],
        [
          'missing member',
          set('aerial-lidar', Object.fromEntries(Object.entries(lidar).filter(([k]) => k !== 'note'))),
        ],
        ['unknown members', set('aerial-lidar', { ...lidar, zeta: 1, alpha: 2 })],
        ['bad member ID', set('aerial-lidar', { ...lidar, id: 'a-' })],
        ['no name', set('aerial-lidar', { ...lidar, name: ' ' })],
        ['long name', set('aerial-lidar', { ...lidar, name: 'n'.repeat(81) })],
        ['platform', set('aerial-lidar', { ...lidar, platform: 'boat' })],
        ['coverage', set('aerial-lidar', { ...lidar, temporalCoverage: 7 })],
        ['scale', set('aerial-lidar', { ...lidar, scale: null })],
        ['threshold list', set('aerial-lidar', { ...lidar, detectionThreshold: [1, 3] })],
        ['threshold member', set('aerial-lidar', { ...lidar, detectionThreshold: { low: 1, high: 3, unit: 'kg/h' } })],
        ['threshold missing', set('aerial-lidar', { ...lidar, detectionThreshold: { low: 1 } })],
        ['threshold zero', set('aerial-lidar', { ...lidar, detectionThreshold: { low: 0, high: 3 } })],
        ['threshold text', set('aerial-lidar', { ...lidar, detectionThreshold: { low: '1', high: 3 } })],
        ['threshold order', set('aerial-lidar', { ...lidar, detectionThreshold: { low: 3, high: 1 } })],
        ['threshold high', set('aerial-lidar', { ...lidar, detectionThreshold: { low: 1, high: 2e6 } })],
        ['uncertainty', set('aerial-lidar', { ...lidar, quantificationUncertainty: -5 })],
        ['uncertainty high', set('aerial-lidar', { ...lidar, quantificationUncertainty: 1000.5 })],
        ['site level', set('aerial-lidar', { ...lidar, siteLevel: 1 })],
        ['references text', set('aerial-lidar', { ...lidar, references: 'Bell' })],
        ['too many references', set('aerial-lidar', { ...lidar, references: Array.from({ length: 9 }, () => 'r') })],
        ['empty reference', set('aerial-lidar', { ...lidar, references: ['ok', ' '] })],
        ['long reference', set('aerial-lidar', { ...lidar, references: ['r'.repeat(401)] })],
        ['no reference', set('aerial-lidar', { ...lidar, references: [] })],
        ['note', set('aerial-lidar', { ...lidar, note: null })],
        ['long note', set('aerial-lidar', { ...lidar, note: 'n'.repeat(1001) })],
        ['other ID', set('drone-tdlas', lidar)],
        ['unchanged', set('drone-tdlas', drone)],
        ['unknown removal', set('drone-x', null)],
        ['no reason', set('drone-tdlas', { ...drone, note: 'Changed' }, ' ')],
      ] as const) {
        await both(`refuses: ${what}`, (e) => e.decide(d as Decision));
      }
      const [later] = await both('a later change', async (e) =>
        (await e.decide(set('aerial-lidar', { ...lidar, quantificationUncertainty: 60 }, 'Later report'))).map(content),
      );
      await both('a revert under a later change', (e) =>
        e.decide({ kind: 'revert', seq: edit?.[0]?.seq ?? 0, reason: 'Wrong report' }),
      );
      await both('revert', async (e) =>
        (await e.decide({ kind: 'revert', seq: later?.[0]?.seq ?? 0, reason: 'Report withdrawn' })).map(content),
      );
      await both('reverted library', library);
      await both('a reviewer', async (e) => {
        await e.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
        const refused = await settled(() => e.decide(set('drone-tdlas', { ...drone, note: 'Changed' })));
        await e.setProfile({ ...PROFILE });
        return refused;
      });
      // Each engine opens the other's project file to the same library.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      const bytes = saved.bytes as Uint8Array;
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const liteSaved = await lite.awaitJob<SaveResult>(await lite.saveProject());
      const { opened } = await openNatively(bytes);
      const { opened: openedLite } = await openNatively(liteSaved.bytes as Uint8Array);
      try {
        await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
        );
        const expected = await library(lite);
        expect(await library(opened.client)).toEqual(expected);
        expect(await library(openedLite.client)).toEqual(expected);
        expect(await library(opener)).toEqual(expected);
      } finally {
        stopNative(opened);
        stopNative(openedLite);
        opener.close();
      }
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 120_000);
  it('records, refuses, reverts and reopens the reconciliation settings as the TypeScript engine does', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const set = (settings: unknown, reason = 'The 2026 reporting year') =>
      ({ kind: 'set_reconciliation', settings, reason }) as Decision;
    const settings = { from: '2026-01-01', to: '2026-12-31', inventoryUncertainty: 30, iterations: 5000, seed: 1 };
    const current = async (e: EngineClient) => (await e.getProject()).methane.reconciliation;
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Methane', profile: { ...PROFILE } });
      await both('no settings', current);
      const [first] = await both('set', async (e) =>
        (
          await e.decide(
            set({ seed: 1, iterations: 5000, to: '2026-12-31', inventoryUncertainty: 30, from: '2026-01-01' }),
          )
        ).map(content),
      );
      expect(first?.[0]?.action).toBe('project.reconciliation');
      const [second] = await both('change', async (e) =>
        (
          await e.decide(set({ ...settings, inventoryUncertainty: 47.5, seed: 4_294_967_295 }, 'Register states 47.5%'))
        ).map(content),
      );
      await both('settings', current);
      for (const [what, d] of [
        ['not an object', set('2026')],
        ['null', set(null)],
        ['missing settings', { kind: 'set_reconciliation', reason: 'The 2026 reporting year' }],
        ['missing members', set({ from: '2026-01-01' })],
        ['unknown members', set({ ...settings, zeta: 1, Alpha: 2 })],
        ['first day not a day', set({ ...settings, from: '2026-02-29' })],
        ['first day not text', set({ ...settings, from: 20260101 })],
        ['last day format', set({ ...settings, to: '31/12/2026' })],
        ['ends before it starts', set({ ...settings, to: '2025-12-31' })],
        ['too long', set({ ...settings, to: '2036-01-09' })],
        ['uncertainty zero', set({ ...settings, inventoryUncertainty: 0 })],
        ['uncertainty high', set({ ...settings, inventoryUncertainty: 1000.5 })],
        ['uncertainty text', set({ ...settings, inventoryUncertainty: '30' })],
        ['too few draws', set({ ...settings, iterations: 99 })],
        ['too many draws', set({ ...settings, iterations: 100_001 })],
        ['draws not whole', set({ ...settings, iterations: 5000.5 })],
        ['seed negative', set({ ...settings, seed: -1 })],
        ['seed too big', set({ ...settings, seed: 4_294_967_296 })],
        ['unchanged', set({ ...settings, inventoryUncertainty: 47.5, seed: 4_294_967_295 })],
        ['no reason', set({ ...settings, seed: 2 }, ' ')],
        ['a revert under a later change', { kind: 'revert', seq: first?.[0]?.seq ?? 0, reason: 'Wrong year' }],
      ] as const) {
        await both(`refuses: ${what}`, (e) => e.decide(d as Decision));
      }
      await both('a reviewer', async (e) => {
        await e.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
        const refused = await settled(() => e.decide(set({ ...settings, seed: 2 })));
        await e.setProfile({ ...PROFILE });
        return refused;
      });
      await both('revert', async (e) =>
        (await e.decide({ kind: 'revert', seq: second?.[0]?.seq ?? 0, reason: 'Back to 30%' })).map(content),
      );
      const [reverted] = await both('reverted', current);
      expect(reverted).toEqual(settings);
      // Each engine opens the other's project file to the same settings.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      const bytes = saved.bytes as Uint8Array;
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const liteSaved = await lite.awaitJob<SaveResult>(await lite.saveProject());
      const { opened } = await openNatively(bytes);
      const { opened: openedLite } = await openNatively(liteSaved.bytes as Uint8Array);
      try {
        await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
        );
        for (const e of [opened.client, openedLite.client, opener]) expect(await current(e)).toEqual(settings);
      } finally {
        stopNative(opened);
        stopNative(openedLite);
        opener.close();
      }
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 120_000);

  it('records, refuses, reverts and reopens the attribution settings as the TypeScript engine does', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const set = (settings: unknown, reason = 'The aerial survey of 2026') =>
      ({ kind: 'set_attribution', settings, reason }) as Decision;
    const settings = { radius: 200, near: 50, windTolerance: 45 };
    const current = async (e: EngineClient) => (await e.getProject()).methane.attribution;
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Methane', profile: { ...PROFILE } });
      await both('no settings', current);
      const [first] = await both('set', async (e) =>
        (await e.decide(set({ windTolerance: 45, near: 50, radius: 200 }))).map(content),
      );
      expect(first?.[0]?.action).toBe('project.attribution');
      const [second] = await both('change', async (e) =>
        (await e.decide(set({ radius: 50_000, near: 0, windTolerance: 0.25 }, 'Satellite plumes'))).map(content),
      );
      await both('settings', current);
      for (const [what, d] of [
        ['not an object', set('200')],
        ['null', set(null)],
        ['a list', set([settings])],
        ['missing settings', { kind: 'set_attribution', reason: 'The aerial survey of 2026' }],
        ['missing members', set({ near: 50 })],
        ['unknown members', set({ ...settings, zeta: 1, Alpha: 2 })],
        ['radius zero', set({ ...settings, radius: 0 })],
        ['radius too far', set({ ...settings, radius: 50_000.5 })],
        ['radius text', set({ ...settings, radius: '200' })],
        ['near below zero', set({ ...settings, near: -0.5 })],
        ['near null', set({ ...settings, near: null })],
        ['near beyond the radius', set({ ...settings, near: 200.5 })],
        ['near too far and beyond', set({ radius: -5, near: 60_000, windTolerance: 45 })],
        ['tolerance zero', set({ ...settings, windTolerance: 0 })],
        ['tolerance crosswind', set({ ...settings, windTolerance: 90.5 })],
        ['tolerance text', set({ ...settings, windTolerance: '45' })],
        ['unchanged', set({ radius: 50_000, near: 0, windTolerance: 0.25 })],
        ['no reason', set({ ...settings, radius: 300 }, ' ')],
        ['a revert under a later change', { kind: 'revert', seq: first?.[0]?.seq ?? 0, reason: 'Wrong radius' }],
      ] as const) {
        await both(`refuses: ${what}`, (e) => e.decide(d as Decision));
      }
      await both('a reviewer', async (e) => {
        await e.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
        const refused = await settled(() => e.decide(set({ ...settings, radius: 300 })));
        await e.setProfile({ ...PROFILE });
        return refused;
      });
      await both('revert', async (e) =>
        (await e.decide({ kind: 'revert', seq: second?.[0]?.seq ?? 0, reason: 'Back to the aerial survey' })).map(
          content,
        ),
      );
      const [reverted] = await both('reverted', current);
      expect(reverted).toEqual(settings);
      // Each engine opens the other's project file to the same settings.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      const bytes = saved.bytes as Uint8Array;
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const liteSaved = await lite.awaitJob<SaveResult>(await lite.saveProject());
      const { opened } = await openNatively(bytes);
      const { opened: openedLite } = await openNatively(liteSaved.bytes as Uint8Array);
      try {
        await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
        );
        for (const e of [opened.client, openedLite.client, opener]) expect(await current(e)).toEqual(settings);
        // Reverting the first entry now takes the settings away.
        await both('revert the first', async (e) =>
          (await e.decide({ kind: 'revert', seq: first?.[0]?.seq ?? 0, reason: 'No attribution' })).map(content),
        );
        await both('none again', current);
      } finally {
        stopNative(opened);
        stopNative(openedLite);
        opener.close();
      }
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 120_000);

  it('attributes measurements to the equipment upwind as the TypeScript engine does, to the bit', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const csv = (lines: string[]) => new TextEncoder().encode(`${lines.join('\n')}\n`);
    const feature = (properties: Record<string, string | null>, geometry: unknown) => ({
      type: 'Feature',
      properties,
      geometry,
    });
    const square = (lon: number, lat: number, h: number) => [
      [lon - h, lat - h],
      [lon + h, lat - h],
      [lon + h, lat + h],
      [lon - h, lat + h],
      [lon - h, lat - h],
    ];
    const pads = {
      type: 'FeatureCollection',
      features: [
        // A pad's boundary with a hole, a pipeline, two wells as one source, an unclosed ring.
        feature(
          { Site: 'West', Asset: 'Pad 3', Source: null },
          {
            type: 'Polygon',
            coordinates: [square(-2.3, 57.2, 0.001), square(-2.3, 57.2, 0.0003)],
          },
        ),
        feature(
          { Site: 'West', Asset: 'Export line', Source: null },
          {
            type: 'LineString',
            coordinates: [
              [-2.3, 57.2015],
              [-2.29, 57.2015],
            ],
          },
        ),
        feature(
          { Site: 'West', Asset: 'Wells', Source: 'W1' },
          {
            type: 'MultiPoint',
            coordinates: [
              [-2.302, 57.198],
              [-2.298, 57.198],
            ],
          },
        ),
        feature(
          { Site: 'Delta', Asset: null, Source: null },
          {
            type: 'MultiPolygon',
            coordinates: [[square(-2.25, 57.15, 0.0005)], [square(-2.24, 57.15, 0.0005).slice(0, 4)]],
          },
        ),
        // Across the antimeridian: a platform and its flowline, as one collection.
        feature(
          { Site: 'Dateline', Asset: 'Platform', Source: null },
          {
            type: 'GeometryCollection',
            geometries: [
              { type: 'Point', coordinates: [179.9995, 0.0005] },
              {
                type: 'LineString',
                coordinates: [
                  [179.998, 0],
                  [179.999, 0],
                ],
              },
            ],
          },
        ),
        // A trunk line across thirty degrees of latitude, checked for every measurement.
        feature(
          { Site: 'Trunk', Asset: null, Source: 'Trunk line' },
          {
            type: 'LineString',
            coordinates: [
              [10, 0],
              [10, 30],
            ],
          },
        ),
        feature({ Site: 'Nowhere', Asset: null, Source: null }, null),
        feature({ Site: null, Asset: 'Orphan', Source: null }, { type: 'Point', coordinates: [-2.3, 57.2] }),
      ],
    };
    // Plumes over North and South: winds from every direction, some out of range, some rows with no
    // position and some naming their site.
    const plumes = ['Site,Latitude,Longitude,Wind from (deg),Rate (kg/h)'];
    for (let i = 0; i < 1500; i++) {
      const lat = 57.1 + (((i * 7919) % 1000) - 500) / 100_000;
      const lon = -2.1 + (((i * 104_729) % 1000) - 500) / 50_000;
      const site = i % 89 === 0 ? 'North' : '';
      const position = i % 97 === 0 ? ',' : `${lat},${lon}`;
      const wind = i % 13 === 0 ? '' : String((i * 37) % 365);
      plumes.push(`${site},${position},${wind},1.0`);
    }
    const files: [string, Uint8Array][] = [
      [
        'equipment.csv',
        csv([
          'Site,Asset,Source,Latitude,Longitude',
          'North,Compressor 1,K-101 seal,57.1012,-2.1',
          'North,Compressor 1,K-101 vent,57.1013,-2.1004',
          'North,Separator,,57.1009,-2.0995',
          ' North ,Separator,V-201 PRV,57.1008,-2.0996',
          'South,,,57.0985,-2.1',
          'South,Wellpad 7,W7 pneumatic,57.0984,-2.1003',
          ',,,57.1,-2.2',
          'East,,,,',
          // Equally near, so ordered by name: UTF-16 puts the surrogate pair first, UTF-8 would not.
          'Ｕnit 7,,,57.1,-2.0975',
          '𝔘nit 7,,,57.1,-2.0975',
          'Caister,Tower,,52.6578,1.718',
        ]),
      ],
      ['pads.geojson', new TextEncoder().encode(JSON.stringify(pads))],
      [
        'survey.csv',
        csv([
          'Site,Latitude,Longitude,Wind from,Rate (kg/h)',
          ',57.1,-2.1,0,2.0',
          ',57.1,-2.1,,1.0',
          ',57.1,-2.1,90,1.0',
          ',57.1,-2.1,180,1.0',
          ',57.1,-2.1,-5,1.0',
          ',57.1,-2.1,400,1.0',
          ',57.1,-2.1,0.5,1.0',
          ',57.2,-2.3,270,1.0',
          ',57.2007,-2.3,0,1.0',
          ',57.15,-2.2445,,1.0',
          ',0,-179.9995,270,1.0',
          ',15,10.001,90,1.0',
          ',15,10.001,270,1.0',
          ',89.9999,0,0,1.0',
          ',-33.9,151.2,45,1.0',
          ',,,0,1.0',
          'North,57.1,-2.1,0,1.0',
        ]),
      ],
      ['plumes.csv', csv(plumes)],
      ['grid.csv', csv(['Site,Easting,Northing,Wind from', ',651409.903,313177.270,200', ',651500,313200,'])],
      ['inventory.csv', csv(['Site,Source,Rate (kg/h)', 'North,K-101 seal,0.8'])],
    ];
    const role = (datasetId: string, r: unknown) =>
      ({ kind: 'set_methane_role', datasetId, role: r, reason: 'From the GIS team' }) as Decision;
    const none = {
      asset: null,
      source: null,
      rate: null,
      uncertainty: null,
      time: null,
      hours: null,
      wind: null,
      technology: null,
    };
    const attribute = async (e: EngineClient) => e.awaitJob<Attribution>(await e.attribute());
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Methane', profile: { ...PROFILE } });
      const ids: string[] = [];
      for (const [name, bytes] of files) {
        const [id] = await both(`import ${name}`, async (e) => {
          const ds = await e.awaitJob<DatasetSummary>(await e.importFile({ kind: 'bytes', bytes, name }));
          return ds.id;
        });
        ids.push(id);
      }
      const [equipment, padsId, survey, plumesId, grid, inventory] = ids as [
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      const column = async (datasetId: string, name: string) =>
        (await lite.getSchema(datasetId)).columns.find((c) => c.name === name)?.id ?? null;
      await both('refuses: no settings', (e) => e.attribute());
      const measurements = (site: string | null, wind: string | null) => ({
        ...none,
        kind: 'measurements',
        site,
        wind,
        technology: 'aerial-lidar',
      });
      for (const [what, d] of [
        ['equipment', role(equipment, { ...none, kind: 'locations', site: 'c0', asset: 'c1', source: 'c2' })],
        [
          'pads',
          role(padsId, {
            ...none,
            kind: 'locations',
            site: await column(padsId, 'Site'),
            asset: await column(padsId, 'Asset'),
            source: await column(padsId, 'Source'),
          }),
        ],
        ['survey', role(survey, { ...measurements('c0', 'c3'), rate: 'c4' })],
        ['plumes', role(plumesId, { ...measurements('c0', 'c3'), rate: 'c4' })],
        ['grid', role(grid, measurements(null, 'c3'))],
        ['inventory', role(inventory, { ...none, kind: 'inventory', site: 'c0', source: 'c1', rate: 'c2' })],
        [
          'settings',
          {
            kind: 'set_attribution',
            settings: { radius: 2000, near: 30, windTolerance: 30 },
            reason: 'The aerial survey of 2026',
          },
        ],
      ] as const) {
        await both(what, async (e) => (await e.decide(d as Decision)).map(content));
      }
      const [a] = await both('the attribution', attribute);
      expect(a.places).toBe(15);
      expect(a.datasets.map((d) => [d.name, d.kind, d.rows, d.places, d.noName, d.noPosition, d.problem])).toEqual([
        ['equipment', 'locations', 11, 9, 1, 1, null],
        ['pads', 'locations', 8, 6, 1, 1, null],
        ['survey', 'measurements', 17, 0, 0, 1, null],
        ['plumes', 'measurements', 1500, 0, 0, 15, null],
        [
          'grid',
          'measurements',
          2,
          0,
          0,
          2,
          'The coordinate reference system of the data is not known, so its rows cannot be placed on the map.',
        ],
      ]);
      expect(a.rows.slice(0, 16).map((r) => [r.status, r.site, r.asset, r.source])).toEqual([
        ['attributed', 'North', null, null],
        ['ambiguous', null, null, null],
        ['ambiguous', null, null, null],
        ['attributed', 'South', null, null],
        ['ambiguous', null, null, null],
        ['ambiguous', null, null, null],
        ['attributed', 'North', null, null],
        ['attributed', 'West', 'Pad 3', null],
        ['attributed', 'West', null, null],
        ['attributed', 'Delta', null, null],
        ['attributed', 'Dateline', 'Platform', null],
        ['unattributed', null, null, null],
        ['attributed', 'Trunk', null, 'Trunk line'],
        ['unattributed', null, null, null],
        ['unattributed', null, null, null],
        ['not-placed', null, null, null],
      ]);
      // From the east, the two units are equally near and upwind: listed in UTF-16 order.
      expect(a.rows[2]?.candidates.filter((c) => c.counted).map((c) => c.site)).toEqual(['𝔘nit 7', 'Ｕnit 7']);
      expect(a.rows[7]?.candidates[0]).toMatchObject({ asset: 'Pad 3', wind: 'near' });
      expect(a.rows[8]?.candidates[0]).toMatchObject({ asset: 'Pad 3', distance: 0, bearing: null });
      expect(a.datasets[2]).toMatchObject({ named: 1, attributed: 8, ambiguous: 4, unattributed: 3, invalidWind: 2 });
      expect(a.counts.rows).toBe(16 + 1500 - 17 + 2);
      // A Reviewer may attribute; nothing is recorded.
      await both('a reviewer', async (e) => {
        await e.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
        const again = await attribute(e);
        await e.setProfile({ ...PROFILE });
        return again;
      });
      // The grid's coordinates, once their system is known, are transformed and placed.
      await both('the grid system', async (e) =>
        (
          await e.decide({
            kind: 'override_detection',
            datasetId: grid,
            property: 'crs',
            value: { code: 'EPSG:27700', source: 'user' },
            reason: 'Grid stated by the survey contractor',
          })
        ).map(content),
      );
      // The survey's wind read as text no longer fits its role, which is left unread.
      await both('the survey wind as text', async (e) =>
        (
          await e.decide({
            kind: 'override_detection',
            datasetId: survey,
            columnId: 'c3',
            property: 'type',
            value: 'string',
            reason: 'Directions are given as compass points',
          })
        ).map(content),
      );
      const [b] = await both('the attribution again', attribute);
      expect(b.datasets[2]?.problem).toBe('Column Wind from holds string values; a wind direction is a number.');
      expect(b.datasets[4]).toMatchObject({ noPosition: 0, problem: null });
      // The tower lies east of the first point, 101° off a wind from 200°; the second gives no wind.
      const caister = b.rows.filter((r) => r.datasetId === grid);
      expect(caister.map((r) => [r.status, r.site, r.asset, r.candidates[0]?.wind])).toEqual([
        ['unattributed', null, null, 'not-upwind'],
        ['attributed', 'Caister', 'Tower', 'no-wind'],
      ]);
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 120_000);

  it('records, refuses, reverts and reopens investigations as the TypeScript engine does', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const investigate = (site: unknown, investigation: unknown, reason = 'Field visit of 2026-07-03') =>
      ({ kind: 'set_investigation', site, investigation, reason }) as Decision;
    const found = {
      site: 'North',
      cause: 'missing-source',
      explanation: 'A compressor vent the register lacks.',
      adjustment: 2.5,
      uncertainty: 40,
    };
    const current = async (e: EngineClient) => (await e.getProject()).methane.investigations;
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Methane', profile: { ...PROFILE } });
      await both('none', current);
      const [first] = await both('record', async (e) =>
        (
          await e.decide(
            investigate(' North', {
              uncertainty: 40,
              adjustment: 2.5,
              explanation: '\uFEFF A compressor vent the register lacks.\n',
              cause: 'missing-source',
              site: 'North\u3000',
            }),
          )
        ).map(content),
      );
      expect(first?.[0]?.action).toBe('project.investigation');
      expect(first?.[0]?.new).toEqual(found);
      const [second] = await both('change', async (e) =>
        (
          await e.decide(investigate('North', { ...found, adjustment: -0.000_125, uncertainty: 999.5 }, 'Re-measured'))
        ).map(content),
      );
      for (const [what, site, cause] of [
        ['a site outside the Basic Multilingual Plane', '𝔘nit 7', 'intermittent'],
        ['a full-width site', 'Ｕnit 7', 'measurement'],
        ['an accented site', 'Ünïcode Pad', 'other'],
      ] as const) {
        await both(what, async (e) =>
          (await e.decide(investigate(site, { ...found, site, cause, adjustment: 0, uncertainty: null }))).map(content),
        );
      }
      const [listed] = await both('in site order', current);
      expect(listed.map((i) => i.site)).toEqual(['North', 'Ünïcode Pad', '𝔘nit 7', 'Ｕnit 7']);
      const long = '\u{1F600}'.repeat(101);
      for (const [what, d] of [
        ['a site that is not text', investigate(7, found)],
        ['an empty site', investigate(' \u3000', found)],
        ['a site too long', investigate(long, { ...found, site: long })],
        ['nothing to remove', investigate('South', null)],
        ['not an object', investigate('North', 'found')],
        ['no investigation', { kind: 'set_investigation', site: 'North', reason: 'Field visit of 2026-07-03' }],
        ['missing members', investigate('North', { site: 'North' })],
        ['unknown members', investigate('North', { ...found, zeta: 1, Alpha: 2 })],
        ['its site not text', investigate('North', { ...found, site: ['North'] })],
        ['its site empty', investigate('North', { ...found, site: '\uFEFF' })],
        ['a cause', investigate('North', { ...found, cause: 'leak' })],
        ['an explanation not text', investigate('North', { ...found, explanation: 7 })],
        ['no explanation', investigate('North', { ...found, explanation: ' \n ' })],
        ['an explanation too long', investigate('North', { ...found, explanation: '\u00e9'.repeat(1001) })],
        ['an adjustment not a number', investigate('North', { ...found, adjustment: '2.5' })],
        ['an adjustment too large', investigate('North', { ...found, adjustment: 1_000_000_000.5 })],
        ['an adjustment too low', investigate('North', { ...found, adjustment: -1e10 })],
        ['an uncertainty of zero', investigate('North', { ...found, uncertainty: 0 })],
        ['an uncertainty too high', investigate('North', { ...found, uncertainty: 1000.5 })],
        ['an uncertainty as text', investigate('North', { ...found, uncertainty: '40' })],
        ['an uncertain zero', investigate('North', { ...found, adjustment: 0 })],
        ['another site', investigate('South', found)],
        ['unchanged', investigate('North', { ...found, adjustment: -0.000_125, uncertainty: 999.5 })],
        ['no reason', investigate('North', found, ' ')],
        ['a revert under a later change', { kind: 'revert', seq: first?.[0]?.seq ?? 0, reason: 'Wrong site' }],
      ] as const) {
        await both(`refuses: ${what}`, (e) => e.decide(d as Decision));
      }
      await both('a reviewer', async (e) => {
        await e.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
        const refused = await settled(() => e.decide(investigate('North', null)));
        await e.setProfile({ ...PROFILE });
        return refused;
      });
      await both('revert', async (e) =>
        (await e.decide({ kind: 'revert', seq: second?.[0]?.seq ?? 0, reason: 'The first finding stands' })).map(
          content,
        ),
      );
      await both('remove', async (e) =>
        (await e.decide(investigate('Ｕnit 7', null, 'Recorded in error'))).map(content),
      );
      const [kept] = await both('kept', current);
      expect(kept.map((i) => i.site)).toEqual(['North', 'Ünïcode Pad', '𝔘nit 7']);
      expect(kept[0]).toEqual(found);
      // Both engines open each engine's project file to the same investigations.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      const bytes = saved.bytes as Uint8Array;
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const openerLite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const liteSaved = await lite.awaitJob<SaveResult>(await lite.saveProject());
      const liteBytes = liteSaved.bytes as Uint8Array;
      const { opened } = await openNatively(bytes);
      const { opened: openedLite } = await openNatively(liteBytes);
      try {
        await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
        );
        await openerLite.awaitJob<ProjectOpenReport>(
          await openerLite.openProject({ kind: 'bytes', bytes: liteBytes, name: liteSaved.fileName }),
        );
        for (const e of [opened.client, openedLite.client, opener, openerLite]) {
          expect(await current(e)).toEqual(kept);
        }
      } finally {
        stopNative(opened);
        stopNative(openedLite);
        opener.close();
        openerLite.close();
      }
      // A project holds at most 1,000 investigations.
      for (const e of [nat.client, lite]) {
        for (let i = kept.length; i < 1000; i++) {
          const site = `Site ${i}`;
          await e.decide(investigate(site, { ...found, site }));
        }
      }
      await both('refuses: the 1,001st', (e) => e.decide(investigate('One more', { ...found, site: 'One more' })));
      await both('the thousand', async (e) => (await current(e)).length);
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 120_000);

  it('gives datasets methane roles, refuses, reverts and reopens them, and builds the same hierarchy as the TypeScript engine', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const order = new Map<string, string>();
    const hierarchy = async (what: string) => {
      const [h] = await both(what, (e) => e.getMethaneHierarchy());
      orderDifferences(h, await lite.getMethaneHierarchy(), 'hierarchy', order);
      return h;
    };
    const csv = (lines: string[]) => new TextEncoder().encode(`${lines.join('\n')}\n`);
    const files: [string, Uint8Array][] = [
      [
        'inventory.csv',
        csv([
          'Site,Asset,Source,Emission rate (kg/h)',
          'North,Compressor 1,K-101 seal,0.8',
          'North,Compressor 1,K-101 vent,1.2',
          'North,Separator,V-201 PRV,0.3',
          'North,,Tank T-1,2.5',
          ' South ,Wellpad 7,W7 pneumatic,0.4',
          ',Wellpad 9,W9 pneumatic,0.4',
          'South,Wellpad 7,,0.1',
          'south,Wellpad 8,W8 tank,1.9',
          'North,Separator,K-101 vent,0.2',
          'Ünïcode  Pad,Ärea 1,Ölé tank,0.5',
          'ünïcode pad,Ärea 1,Ölé tank,0.5',
        ]),
      ],
      [
        'locations.csv',
        csv([
          'Site,Asset,Source,Latitude,Longitude',
          'North,Compressor 1,K-101 seal,57.1001,-2.1001',
          'North,Compressor 1,K-101 vent,57.1002,-2.1002',
          'North,Separator,,57.1003,-2.1003',
          'East,,,57.2001,-2.2001',
          'South,Wellpad 7,W7 pneumatic,57.3001,-2.3001',
        ]),
      ],
      [
        'survey.csv',
        csv([
          'Site,Source,Tag,Rate (kg/h),Detected at',
          'North,K-101 seal,101,1.1,2026-03-02T10:00:00Z',
          'North,Flare stack,102,4.0,2026-03-02T10:05:00Z',
          ',,103,0.9,2026-03-02T10:10:00Z',
          ',Tank T-1,104,2.2,2026-03-02T10:15:00Z',
          'West,,105,3.3,2026-03-02T10:20:00Z',
        ]),
      ],
      [
        'operations.csv',
        csv([
          'Site,Day,Hours on (h),Uptime (%),Note,Emitted (t),Flow (bbl/d)',
          'North,2026-03-01,24,100,running,0.5,1200',
          'North,2026-03-02,20,83,trip,0.4,1000',
          'South,2026-03-01,12,50,maintenance,0.2,600',
        ]),
      ],
    ];
    const role = (datasetId: string, r: unknown, reason = 'Per the operator inventory') =>
      ({ kind: 'set_methane_role', datasetId, role: r, reason }) as Decision;
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Methane', profile: { ...PROFILE } });
      const ids: string[] = [];
      for (const [name, bytes] of files) {
        const [id] = await both(`import ${name}`, async (e) => {
          const ds = await e.awaitJob<DatasetSummary>(await e.importFile({ kind: 'bytes', bytes, name }));
          return ds.id;
        });
        ids.push(id);
      }
      const [inv, loc, sur, ops] = ids as [string, string, string, string];
      await hierarchy('no roles');
      await both('refuses: no role to remove', (e) => e.decide(role(loc, null)));
      const unset = { rate: null, uncertainty: null, time: null, hours: null, wind: null };
      const inventory = {
        kind: 'inventory',
        site: 'c0',
        asset: 'c1',
        source: 'c2',
        ...unset,
        rate: 'c3',
        technology: null,
      };
      const locations = { kind: 'locations', site: 'c0', asset: 'c1', source: 'c2', ...unset, technology: null };
      const survey = {
        kind: 'measurements',
        site: 'c0',
        asset: null,
        source: 'c1',
        ...unset,
        rate: 'c3',
        time: 'c4',
        technology: 'aerial-lidar',
      };
      const operations = {
        kind: 'operations',
        site: 'c0',
        asset: null,
        source: null,
        ...unset,
        time: 'c1',
        hours: 'c2',
        technology: null,
      };
      await both('inventory', async (e) => (await e.decide(role(inv, inventory))).map(content));
      await both('locations', async (e) => (await e.decide(role(loc, locations, 'From the GIS team'))).map(content));
      const [first] = await both('survey', async (e) =>
        (await e.decide(role(sur, survey, 'Aerial survey of March 2026'))).map(content),
      );
      await both('summaries', async (e) => (await e.getProject()).datasets.map((d) => d.methaneRole));
      const h = await hierarchy('three roles');
      expect(h.conflictCount).toBeGreaterThan(8);
      expect(h.conflicts.map((c) => c.kind)).toContain('similar-names');
      // Edits and exclusions change what the working stage names.
      await both('edit', async (e) =>
        (
          await e.decide({
            kind: 'edit_cell',
            datasetId: inv,
            rowId: 5,
            columnId: 'c0',
            value: { text: 'South' },
            reason: 'The field sheet names the site',
          })
        ).map(content),
      );
      await both('exclude', async (e) =>
        (await e.decide({ kind: 'exclude_rows', datasetId: inv, rows: [7], reason: 'Decommissioned in 2025' })).map(
          content,
        ),
      );
      await hierarchy('edited and excluded');
      // Whole numbers name sources as their canonical text.
      const [second] = await both('survey by tag', async (e) =>
        (await e.decide(role(sur, { ...survey, source: 'c2' }, 'Sources by tag'))).map(content),
      );
      await hierarchy('tags');
      await both('operations', async (e) =>
        (await e.decide(role(ops, operations, 'Operating hours from the control room'))).map(content),
      );
      await hierarchy('operations');
      await both('a step', async (e) => {
        const handle = await e.applyStep(
          inv,
          {
            kind: 'calculate',
            name: 'Doubled',
            expression: { op: 'multiply', left: { column: 'c3' }, right: { value: 2 } },
          },
          'Twice the rate',
        );
        await e.awaitJob<unknown>(handle);
        return (await e.getSchema(inv)).columns.map((c) => c.name);
      });
      const doubled = (await nat.client.getSchema(inv)).columns.find((c) => c.name === 'Doubled')?.id ?? '';
      for (const [what, d] of [
        ['not an object', role(inv, 'inventory')],
        ['missing role', { kind: 'set_methane_role', datasetId: inv, reason: 'Per the inventory' }],
        ['missing members', role(inv, { kind: 'inventory' })],
        ['unknown members', role(inv, { ...inventory, zeta: 1, alpha: 2 })],
        ['bad kind', role(inv, { ...inventory, kind: 'emissions' })],
        ['empty site', role(inv, { ...inventory, site: '' })],
        ['asset not text', role(inv, { ...inventory, asset: 3 })],
        ['source not text', role(inv, { ...inventory, source: true })],
        ['bad technology', role(sur, { ...survey, technology: 'Aerial' })],
        ['inventory without site', role(inv, { ...inventory, site: null })],
        ['inventory without source', role(inv, { ...inventory, source: null })],
        ['locations without site', role(loc, { ...locations, site: null })],
        ['asset without site', role(sur, { ...survey, site: null, asset: 'c1', source: null })],
        ['source without site', role(sur, { ...survey, site: null })],
        ['measurements without technology', role(sur, { ...survey, technology: null })],
        ['inventory with technology', role(inv, { ...inventory, technology: 'aerial-lidar' })],
        ['locations with technology', role(loc, { ...locations, technology: 'aerial-lidar' })],
        ['unknown technology', role(sur, { ...survey, technology: 'drone-x' })],
        ['unknown column', role(inv, { ...inventory, asset: 'c99' })],
        ["a step's column of numbers as an asset", role(inv, { ...inventory, asset: doubled })],
        ['number column', role(inv, { ...inventory, asset: 'c3' })],
        ['date-time column', role(sur, { ...survey, source: 'c4' })],
        ['column twice', role(inv, { ...inventory, source: 'c0' })],
        ['rate not text', role(inv, { ...inventory, rate: 3 })],
        ['hours missing', role(inv, { kind: 'inventory', site: 'c0', asset: null, source: 'c2', technology: null })],
        ['operations without site', role(ops, { ...operations, site: null })],
        ['operations without hours', role(ops, { ...operations, hours: null })],
        ['operations with an asset', role(ops, { ...operations, asset: 'c4' })],
        ['operations with a technology', role(ops, { ...operations, technology: 'aerial-lidar' })],
        ['operations with a rate', role(ops, { ...operations, rate: 'c5' })],
        ['locations with an uncertainty', role(loc, { ...locations, uncertainty: 'c3' })],
        ['uncertainty without rate', role(inv, { ...inventory, rate: null, uncertainty: 'c3' })],
        ['inventory with a time', role(inv, { ...inventory, time: 'c1' })],
        ['locations with a time', role(loc, { ...locations, time: 'c1' })],
        ['measurements with hours', role(sur, { ...survey, hours: 'c2' })],
        ['rate of text', role(sur, { ...survey, rate: 'c1' })],
        ['rate with no unit', role(sur, { ...survey, rate: 'c2' })],
        ['uncertainty of text', role(sur, { ...survey, uncertainty: 'c0' })],
        ['uncertainty in kg/h', role(sur, { ...survey, uncertainty: 'c3' })],
        ['time of whole numbers', role(sur, { ...survey, time: 'c2' })],
        [
          'inventory rate in bbl/d',
          role(ops, { ...operations, kind: 'inventory', time: null, hours: null, source: 'c4', rate: 'c6' }),
        ],
        [
          'measured rate in t',
          role(ops, { ...operations, kind: 'measurements', hours: null, technology: 'aerial-lidar', rate: 'c5' }),
        ],
        [
          'uncertainty in t',
          role(ops, {
            ...operations,
            kind: 'inventory',
            time: null,
            hours: null,
            source: 'c4',
            rate: 'c5',
            uncertainty: 'c5',
          }),
        ],
        ['hours of text', role(ops, { ...operations, hours: 'c4' })],
        ['hours in %', role(ops, { ...operations, hours: 'c3' })],
        ['time of numbers', role(ops, { ...operations, time: 'c2' })],
        ['locations with wind', role(loc, { ...locations, wind: 'c3' })],
        ['wind of text', role(sur, { ...survey, source: 'c2', wind: 'c1' })],
        ['wind with a unit', role(sur, { ...survey, rate: null, wind: 'c3' })],
        ['wind of date-times', role(sur, { ...survey, time: null, wind: 'c4' })],
        ['wind twice', role(sur, { ...survey, wind: 'c3' })],
        ['wind not text', role(sur, { ...survey, wind: 90 })],
        ['unchanged', role(inv, inventory)],
        ['no reason', role(inv, { ...inventory, asset: null }, ' ')],
        ['unknown dataset', role('ds99', inventory)],
        ['dataset not text', role(7 as unknown as string, inventory)],
        [
          're-read',
          {
            kind: 'override_detection',
            datasetId: inv,
            property: 'delimiter',
            value: ';',
            reason: 'The file is semicolon separated',
          },
        ],
        ['revert under a later change', { kind: 'revert', seq: first?.[0]?.seq ?? 0, reason: 'Wrong role' }],
      ] as const) {
        await both(`refuses: ${what}`, (e) => e.decide(d as Decision));
      }
      // A role can name a column a step made (decision D-50); its step then stays while it does.
      await both('the calculated rate', async (e) =>
        (await e.decide(role(inv, { ...inventory, rate: doubled }, 'Twice the rate'))).map(content),
      );
      const stepOf = async (e: EngineClient) =>
        (await e.getProject()).datasets.find((d) => d.id === inv)?.steps.at(-1) as unknown as {
          id: string;
          seq: number;
        };
      await both('refuses: removing its step', async (e) => e.removeStep(inv, (await stepOf(e)).id, 'Not wanted'));
      await both('refuses: reverting its step', async (e) =>
        e.decide({ kind: 'revert', seq: (await stepOf(e)).seq, reason: 'Not wanted' }),
      );
      const [back] = await both("the file's rate again", async (e) =>
        (await e.decide(role(inv, inventory, 'As the inventory gives it'))).map(content),
      );
      await both('a step no role names goes', async (e) =>
        content(await e.removeStep(inv, (await stepOf(e)).id, 'Not wanted')),
      );
      const [gone] = await both('refuses: the role that named its column', (e) =>
        e.decide({ kind: 'revert', seq: back?.[0]?.seq ?? 0, reason: 'Doubled again' }),
      );
      expect(gone).toMatchObject({ code: 'INVALID_INPUT' });
      // A technology stays in the library while measurements come from it. The drone survey reads its
      // wind directions from a column of numbers with no unit, so the saved files carry a wind column.
      const lidar: Record<string, unknown> = { ...(await lite.getProject()).methane.technologies[1] };
      const drone = { ...lidar, id: 'drone-tdlas', name: 'Drone, laser absorption', platform: 'drone' };
      const [added] = await both('add drone', async (e) =>
        (
          await e.decide({
            kind: 'set_technology',
            id: 'drone-tdlas',
            technology: drone,
            reason: 'New provider',
          } as Decision)
        ).map(content),
      );
      await both('survey by drone', async (e) =>
        (await e.decide(role(sur, { ...survey, technology: 'drone-tdlas', wind: 'c2' }, 'Drone survey'))).map(content),
      );
      await both('refuses: removal in use', (e) =>
        e.decide({ kind: 'set_technology', id: 'drone-tdlas', technology: null, reason: 'Contract ended' }),
      );
      await both('refuses: revert of the addition in use', (e) =>
        e.decide({ kind: 'revert', seq: added?.[0]?.seq ?? 0, reason: 'Contract not signed' }),
      );
      // With no role, the first role's technology can go; reverting the removal of the role gives
      // back the one before it, and reverting that one would need the technology removed.
      const [paused] = await both('no role', async (e) =>
        (await e.decide(role(sur, null, 'Pause the survey'))).map(content),
      );
      await both('remove lidar', async (e) =>
        (
          await e.decide({ kind: 'set_technology', id: 'aerial-lidar', technology: null, reason: 'Provider dropped' })
        ).map(content),
      );
      await both('revert the pause', async (e) =>
        (await e.decide({ kind: 'revert', seq: paused?.[0]?.seq ?? 0, reason: 'Survey resumed' })).map(content),
      );
      await both('refuses: technology gone', (e) =>
        e.decide({ kind: 'revert', seq: second?.[0]?.seq ?? 0, reason: 'Back to aerial' }),
      );
      await both('a reviewer', async (e) => {
        await e.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
        const refused = await settled(() => e.decide(role(loc, null, 'No locations')));
        await e.setProfile({ ...PROFILE });
        return refused;
      });
      const final = await hierarchy('after the reverts');
      expect([...order.values()]).toEqual([]);
      // Each engine opens the other's project file to the same roles and hierarchy.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      const bytes = saved.bytes as Uint8Array;
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const liteSaved = await lite.awaitJob<SaveResult>(await lite.saveProject());
      const { opened } = await openNatively(bytes);
      const { opened: openedLite } = await openNatively(liteSaved.bytes as Uint8Array);
      try {
        await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
        );
        const roles = async (e: EngineClient) => (await e.getProject()).datasets.map((d) => d.methaneRole);
        const expected = await roles(lite);
        for (const e of [opened.client, openedLite.client, opener]) {
          expect(await roles(e)).toEqual(expected);
          expect(await e.getMethaneHierarchy()).toEqual(final);
        }
      } finally {
        stopNative(opened);
        stopNative(openedLite);
        opener.close();
      }
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 120_000);

  it('reconciles methane inventories with measurements as the TypeScript engine does, to the bit', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const csv = (lines: string[]) => new TextEncoder().encode(`${lines.join('\n')}\n`);
    // A continuous monitor's hourly readings: zeros are non-detects below its threshold.
    const readings = ['Site,Time,Methane (kg/h)'];
    for (let i = 0; i < 600; i++) {
      const at = new Date(Date.UTC(2026, 4, 1) + i * 3_600_000).toISOString();
      readings.push(`${i < 480 ? 'South' : 'East'},${at},${((i * 37) % 11) / 2}`);
    }
    const files: [string, Uint8Array][] = [
      [
        'inventory.csv',
        csv([
          'Site,Source,Emission rate (kg/h),Uncertainty (%)',
          'North,K-101 seal,0.8,25',
          'North,K-101 vent,1.2,',
          'North,V-201 PRV,0.3,1500',
          'North,Tank T-1,2.5,40',
          ' South ,W7 pneumatic,0.4,',
          'South,W8 tank,1.9,60',
          'East,E1 compressor,3.0,30',
          ',W9 pneumatic,0.4,30',
          'West,W1 flare,,',
          'North,K-102 seal,-1,30',
          'Ünïcode Pad,Ölé tank,0.5,0',
          '𝔘nit 7,Tank,0.25,10',
          'Ｕnit 7,Tank,0.25,10',
        ]),
      ],
      ['inventory-tonnes.csv', csv(['Site,Source,Emitted (t)', 'West,Flare,8.76', 'West,Tank,4.38'])],
      [
        'survey.csv',
        csv([
          'Site,Source,Rate (kg/h),Uncertainty (%),Detected at',
          'North,K-101 seal,1.1,30,2026-03-02T10:00:00Z',
          'North,K-101 seal,0.9,,2026-03-02T11:00:00Z',
          'North,Flare stack,4.0,,2026-03-02T10:05:00Z',
          'North,,0.7,,2026-03-02T10:10:00Z',
          'North,K-101 vent,,,2026-03-02T10:15:00Z',
          'North,K-101 seal,1.5,2000,2026-06-10T09:00:00Z',
          'North,Tank T-1,0,,2026-06-10T09:30:00Z',
          'South,W7 pneumatic,0.6,,2026-06-11T08:00:00Z',
          'Pad 9,,2.0,,2026-06-11T09:00:00Z',
          'North,K-101 seal,1.0,,2025-12-31T23:00:00Z',
          'North,K-101 seal,1.0,,',
          'North,K-101 seal,-2,,2026-03-02T12:00:00Z',
          ',K-101 seal,1.0,,2026-03-02T12:00:00Z',
        ]),
      ],
      ['monitor.csv', csv(readings)],
      [
        'satellite.csv',
        csv([
          'Site,Rate (t/d),Overpass',
          'North,6,2026-04-01',
          'North,,2026-05-01',
          'Pad 12,9.6,2026-07-01',
          'North,7.2,2027-01-15',
        ]),
      ],
      ['ogi.csv', csv(['Site,Source,Leak (kg/h),Day', 'West,Tank,0.2,2026-08-01', 'West,Flare,,2026-08-01'])],
      [
        'operations.csv',
        csv([
          'Site,Day,Hours on (h)',
          'North,2026-01-01,4380',
          'South,2026-02-01,8000',
          'South,2026-03-01,1000',
          'East,2025-06-01,100',
          'West,2026-01-01,-5',
          'West,2026-01-01,9000',
          ',2026-01-01,10',
          'North,2026-01-02,',
        ]),
      ],
      ['walk.csv', csv(['Site,Rate (kg/h)', 'North,0.4'])],
    ];
    const role = (datasetId: string, r: unknown, reason = 'Per the operator inventory') =>
      ({ kind: 'set_methane_role', datasetId, role: r, reason }) as Decision;
    const none = { asset: null, source: null, rate: null, uncertainty: null, time: null, hours: null, wind: null };
    const settings = { from: '2026-01-01', to: '2026-12-31', inventoryUncertainty: 30, iterations: 2000, seed: 7 };
    const set = (s: unknown, reason = 'The 2026 reporting year') =>
      ({ kind: 'set_reconciliation', settings: s, reason }) as Decision;
    const reconcile = async (e: EngineClient) => e.awaitJob<Reconciliation>(await e.reconcile());
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Methane', profile: { ...PROFILE } });
      const ids: string[] = [];
      for (const [name, bytes] of files) {
        const [id] = await both(`import ${name}`, async (e) => {
          const ds = await e.awaitJob<DatasetSummary>(await e.importFile({ kind: 'bytes', bytes, name }));
          return ds.id;
        });
        ids.push(id);
      }
      const [inv, tonnes, survey, monitor, satellite, ogi, ops, walk] = ids as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      await both('refuses: no settings', (e) => e.reconcile());
      await both('refuses to export: no settings', (e) => e.exportMethane({ output: 'reconciliation-report' }));
      const lidar = (await lite.getProject()).methane.technologies.find((t) => t.id === 'aerial-lidar');
      const handheld = {
        ...lidar,
        id: 'handheld-ogi',
        name: 'Handheld camera',
        platform: 'handheld',
        detectionThreshold: null,
        quantificationUncertainty: null,
        references: [],
        note: '',
      };
      for (const [what, d] of [
        ['a technology', { kind: 'set_technology', id: 'handheld-ogi', technology: handheld, reason: 'Our crew' }],
        [
          'inventory',
          role(inv, {
            ...none,
            kind: 'inventory',
            site: 'c0',
            source: 'c1',
            rate: 'c2',
            uncertainty: 'c3',
            technology: null,
          }),
        ],
        [
          'tonnes',
          role(tonnes, { ...none, kind: 'inventory', site: 'c0', source: 'c1', rate: 'c2', technology: null }),
        ],
        [
          'survey',
          role(survey, {
            ...none,
            kind: 'measurements',
            site: 'c0',
            source: 'c1',
            rate: 'c2',
            uncertainty: 'c3',
            time: 'c4',
            technology: 'aerial-lidar',
          }),
        ],
        [
          'monitor',
          role(monitor, {
            ...none,
            kind: 'measurements',
            site: 'c0',
            rate: 'c2',
            time: 'c1',
            technology: 'continuous-point-sensors',
          }),
        ],
        [
          'satellite',
          role(satellite, {
            ...none,
            kind: 'measurements',
            site: 'c0',
            rate: 'c1',
            time: 'c2',
            technology: 'satellite-point-source',
          }),
        ],
        [
          'ogi',
          role(ogi, {
            ...none,
            kind: 'measurements',
            site: 'c0',
            source: 'c1',
            rate: 'c2',
            time: 'c3',
            technology: 'handheld-ogi',
          }),
        ],
        [
          'operations',
          role(ops, { ...none, kind: 'operations', site: 'c0', time: 'c1', hours: 'c2', technology: null }),
        ],
        [
          'a walk with no times',
          role(walk, { ...none, kind: 'measurements', site: 'c0', rate: 'c1', technology: 'aerial-lidar' }),
        ],
        ['settings', set(settings)],
      ] as const) {
        await both(what, async (e) => (await e.decide(d as Decision)).map(content));
      }
      const [r] = await both('the reconciliation', reconcile);
      expect(r.periodHours).toBe(8760);
      expect(r.sites.map((s) => [s.site, s.status])).toEqual([
        ['East', 'compared'],
        ['North', 'compared'],
        ['Pad 12', 'screening-only'],
        ['Pad 9', 'not-in-inventory'],
        ['South', 'compared'],
        ['West', 'compared'],
        ['Ünïcode Pad', 'not-measured'],
        // UTF-16 code unit order: a surrogate pair comes before U+FF35, as it would not in UTF-8.
        ['𝔘nit 7', 'not-measured'],
        ['Ｕnit 7', 'not-measured'],
      ]);
      const north = r.sites.find((s) => s.site === 'North');
      expect(north).toMatchObject({ visits: 2, measurements: 7, nonDetects: 2, operatingHours: 4380, screening: 1 });
      expect(north?.operatingFraction).toBe(0.5);
      expect(r.sites.find((s) => s.site === 'West')?.inventory?.value).toBeCloseTo(1.5, 12);
      const skips = (...pairs: [string, number][]) => pairs.map(([reason, rows]) => ({ reason, rows }));
      const notes = (...pairs: [string, number][]) => pairs.map(([note, rows]) => ({ note, rows }));
      expect(r.datasets.map((d) => [d.name, d.use, d.counted, d.skipped, d.notes, d.problem])).toEqual([
        [
          'inventory',
          'inventory',
          10,
          skips(['no-site', 1], ['no-rate', 1], ['rate-out-of-range', 1]),
          notes(['default-uncertainty', 2], ['invalid-uncertainty', 1]),
          null,
        ],
        ['inventory-tonnes', 'inventory', 2, [], notes(['default-uncertainty', 2]), null],
        [
          'survey',
          'measurements',
          9,
          skips(['no-site', 1], ['no-time', 1], ['outside-period', 1], ['rate-out-of-range', 1]),
          notes(['invalid-uncertainty', 1]),
          null,
        ],
        ['monitor', 'measurements', 600, [], notes(['no-uncertainty', 545]), null],
        ['satellite', 'screening', 3, skips(['outside-period', 1]), [], null],
        ['ogi', 'measurements', 1, skips(['no-threshold', 1]), notes(['no-uncertainty', 1]), null],
        [
          'operations',
          'operations',
          3,
          skips(['no-site', 1], ['outside-period', 1], ['no-hours', 1], ['hours-out-of-range', 2]),
          [],
          null,
        ],
        ['walk', 'unused', 0, [], [], 'Measurements need a rate and a time column to be reconciled.'],
      ]);
      // North: visits of 1.0 + 4.0 + 0.7 + 1.5 and 1.5 + 1.5 kg/h, each non-detect at half the
      // threshold, operating half the year.
      expect(north?.measured?.value).toBe(2.55);
      expect(north?.sensitivity).toEqual({
        nonDetectsAtZero: 1.8,
        nonDetectsAtThreshold: 3.3,
        operatingAllPeriod: 5.1,
      });
      expect(north?.agreement).toBe('lower');
      expect(r.totals?.sites).toBe(4);
      // The coverage OGMP 2.0 expects (FR-MET-11, decision D-39): four of the seven sites in the
      // inventory measured; West, lower on its one visit, wants another; Pad 12 was only screened.
      expect(r.coverage.packs.map((p) => p.id)).toEqual(['tracewell.ogmp']);
      expect(r.coverage.checks.map((c) => [c.ruleId, c.findings.map((f) => f.site)])).toEqual([
        ['TW-OGMP-001', []],
        ['TW-OGMP-002', ['West']],
        ['TW-OGMP-003', []],
        ['TW-OGMP-004', ['Pad 12']],
      ]);
      // Each site's rows (FR-MET-08), the same in both engines, and the rows behind its result:
      // its counts, and its measured rate to the bit.
      const rowsOf = async (e: EngineClient, names: string[]) => {
        const out: ReconciliationSiteRows[] = [];
        for (const name of names) out.push(await e.getReconciliationSite(name));
        return out;
      };
      const [siteRows] = await both("the sites' rows", (e) =>
        rowsOf(e, [...r.sites.map((s) => s.site), 'Nowhere', ' South ']),
      );
      for (const [i, s] of r.sites.entries()) {
        const rows = siteRows[i] as ReconciliationSiteRows;
        expect(rows, s.site).toMatchObject({
          site: s.site,
          sourceCount: s.sources,
          visitCount: s.visits,
          detectionCount: s.screening,
        });
        expect(
          rows.visits.reduce((n, v) => n + v.rows, 0),
          s.site,
        ).toBe(s.measurements);
        expect(
          rows.visits.reduce((n, v) => n + v.nonDetects, 0),
          s.site,
        ).toBe(s.nonDetects);
        expect(
          rows.operations.map((o) => o.hours),
          s.site,
        ).toEqual(s.operatingHours === null ? [] : [s.operatingHours]);
        if (s.measured !== null) {
          const mean = rows.visits.reduce((sum, v) => sum + v.rate, 0) / rows.visits.length;
          expect(mean * s.operatingFraction, s.site).toBe(s.measured.value);
        }
      }
      // North's first visit: a source's two rows, a row naming none, and a non-detect.
      expect(siteRows[1]?.visits[0]?.groups.map((g) => [g.source, g.rows, g.nonDetects, g.rowIds])).toEqual([
        ['K-101 seal', 2, 0, [0, 1]],
        ['Flare stack', 1, 0, [2]],
        [null, 1, 0, [3]],
        ['K-101 vent', 1, 1, [4]],
      ]);
      await both('refuses: a site that is not text', (e) => e.getReconciliationSite(7 as unknown as string));
      // Investigations (FR-MET-09): each adjustment drawn from its own stream, to the bit in both.
      const investigate = (site: string, adjustment: number, uncertainty: number | null, cause = 'missing-source') =>
        ({
          kind: 'set_investigation',
          site,
          investigation: { site, cause, explanation: `What was found at ${site}.`, adjustment, uncertainty },
          reason: 'Field visit of 2026-07-03',
        }) as Decision;
      for (const [what, d] of [
        ['North: a vent the inventory lacks', investigate('North', 1.25, 40)],
        ['South: an inventory too high', investigate('South', -0.75, 20, 'inventory-rate')],
        ['Pad 9: not in the inventory', investigate('Pad 9', 1.5, null)],
        ['Pad 12: screening, explained', investigate('Pad 12', 0, null, 'attribution')],
        ['Ünïcode Pad: not measured', investigate('Ünïcode Pad', 0.1, 1000)],
        ['a site no row names', investigate('Nowhere', 9, null, 'other')],
      ] as const) {
        await both(what, async (e) => (await e.decide(d)).map(content));
      }
      const [adjusted] = await both('the reconciliation after investigations', reconcile);
      // Four adjustments are drawn: none for an adjustment of zero or a site no row names.
      expect(adjusted.draws).toBe(r.draws + 4 * settings.iterations);
      // The reconciliation report (FR-MET-12, D-40): the same package from both engines, apart
      // from what each engine's clock put in it, and the reference engine verifies the native one.
      await both('refuses: an output that does not exist', (e) =>
        e.exportMethane({ output: 'workbook' as 'reconciliation-report' }),
      );
      await both('a reviewer may not export', async (e) => {
        await e.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
        const result = await settled(() => e.exportMethane({ output: 'reconciliation-report' }));
        await e.setProfile({ ...PROFILE });
        return result;
      });
      const exportMethane = async (e: EngineClient) =>
        e.awaitJob<MethaneExportResult>(await e.exportMethane({ output: 'reconciliation-report' }));
      const [x, y] = [await exportMethane(nat.client), await exportMethane(lite)];
      expect(
        x.validation.checks.filter((c) => !c.ok),
        'native checks',
      ).toEqual([]);
      expect([x.ok, y.ok]).toEqual([true, true]);
      expect(x.validation).toEqual(y.validation);
      expect(x.manifest.reconciliation.sha256).toBe(sha256Hex(canonicalJson(adjusted as unknown as JsonValue)));
      expect(schemas.methaneExportManifest.safeParse(x.manifest).error?.issues ?? []).toEqual([]);
      expect(readBack.methanePackage(x.bytes as Uint8Array, x.manifest).filter((c) => !c.ok)).toEqual([]);
      const time = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{3}Z)?/g;
      const clockless = (m: MethaneExportResult['manifest']) => ({
        ...m,
        createdAt: '<time>',
        auditHead: { seq: m.auditHead.seq },
        files: m.files.map((f) => ({ path: f.path, role: f.role })),
      });
      expect(clockless(x.manifest)).toEqual(clockless(y.manifest));
      expect(x.manifest.datasets.map((d) => [d.name, d.technology, d.use])).toEqual([
        ['inventory', null, 'inventory'],
        ['inventory-tonnes', null, 'inventory'],
        ['survey', 'aerial-lidar', 'measurements'],
        ['monitor', 'continuous-point-sensors', 'measurements'],
        ['satellite', 'satellite-point-source', 'screening'],
        ['ogi', 'handheld-ogi', 'measurements'],
        ['operations', null, 'operations'],
        ['walk', 'aerial-lidar', 'unused'],
      ]);
      const zipOf = (r: MethaneExportResult) => readZip(r.bytes as Uint8Array);
      const lines = (r: MethaneExportResult) =>
        readPdf(zipOf(r).read('reconciliation.pdf')).pages.map((p) =>
          p.texts.map((t) => ({ ...t, text: t.text.replace(time, '<time>') })),
        );
      expect(lines(x)).toEqual(lines(y));
      const readme = (r: MethaneExportResult) =>
        zipOf(r)
          .readText('README.txt')
          .replace(time, '<time>')
          .replace(/^ {2}(reconciliation\.pdf|audit\.jsonl) .*$/gm, '  $1');
      expect(readme(x)).toBe(readme(y));
      // Characters the report's fonts lack are shown as ?, and it says where the exact text is.
      expect(
        lines(x)
          .flat()
          .map((t) => t.text),
      ).toContain('?nit 7');
      // Recorded alike, as an export of no dataset.
      const clocklessRecord = (r: ExportRecord) => ({ ...r, packageSha256: '', createdAt: '' });
      await both('the export entry', async (e) =>
        (await e.listAudit({ limit: 1, order: 'desc' })).items.map((entry) => {
          const { record } = entry.payload as unknown as { record: ExportRecord };
          return { ...content(entry), payload: { record: clocklessRecord(record) } };
        }),
      );
      await both('the export record', async (e) => (await e.getProject()).exports.map(clocklessRecord));
      // The OGMP 2.0 workbook (protocol 0.37): the same sheets and cells from both engines, apart
      // from the times each engine's clock gave, every cell read back as written.
      const exportWorkbook = async (e: EngineClient) =>
        e.awaitJob<MethaneExportResult>(await e.exportMethane({ output: 'ogmp-workbook' }));
      const [wx, wy] = [await exportWorkbook(nat.client), await exportWorkbook(lite)];
      expect(
        wx.validation.checks.filter((c) => !c.ok),
        'native workbook checks',
      ).toEqual([]);
      expect([wx.ok, wy.ok]).toEqual([true, true]);
      expect(wx.validation).toEqual(wy.validation);
      expect(wx.validation.checks.map((c) => c.id)).toEqual([
        'RB-OPEN',
        'RB-XLSX-STRUCTURE',
        'RB-XLSX-TYPES',
        'RB-XLSX-VALUES',
        'RB-PKG-CHECKSUMS',
        'RB-PKG-CONTENTS',
        'RB-OPEN',
        'RB-XLSX-STRUCTURE',
        'RB-XLSX-TYPES',
        'RB-XLSX-VALUES',
      ]);
      expect(clockless(wx.manifest)).toEqual(clockless(wy.manifest));
      expect(wx.manifest.files.map((f) => [f.path, f.role])).toEqual([
        ['ogmp-reconciliation.xlsx', 'workbook'],
        ['README.txt', 'readme'],
        ['audit.jsonl', 'audit'],
      ]);
      expect(readBack.methanePackage(wx.bytes as Uint8Array, wx.manifest).filter((c) => !c.ok)).toEqual([]);
      const book = (r: MethaneExportResult) => zipOf(r).read('ogmp-reconciliation.xlsx');
      const timeless = (v: unknown) =>
        typeof v === 'string'
          ? v.replace(time, '<time>')
          : v !== null && typeof v === 'object' && 'datetime' in v
            ? '<time>'
            : v;
      const sheetNames = openWorkbook(book(wx)).sheets.map((s) => s.name);
      expect(sheetNames).toEqual(openWorkbook(book(wy)).sheets.map((s) => s.name));
      expect(sheetNames).toEqual([
        'Summary',
        'Sites',
        'Visits',
        'Investigations',
        'Coverage',
        'Datasets',
        'Left out and noted',
        'Technologies',
        'Decisions',
      ]);
      for (const name of sheetNames) {
        const rowsOf = (r: MethaneExportResult) => (workbookSheet(book(r), name) ?? []).map((row) => row.map(timeless));
        expect(rowsOf(wx), `${name} sheet`).toEqual(rowsOf(wy));
      }
      // Each site with a measurement has its visits, each with a day and a rate.
      const visits = workbookSheet(book(wx), 'Visits') ?? [];
      expect(visits.length).toBeGreaterThan(1);
      expect(new Set(visits.slice(1).map((v) => v[0]))).toEqual(
        new Set(adjusted.sites.filter((s) => s.visits > 0).map((s) => s.site)),
      );
      expect(readme(wx).replace(/^ {2}ogmp-reconciliation\.xlsx .*$/m, '')).toBe(
        readme(wy).replace(/^ {2}ogmp-reconciliation\.xlsx .*$/m, ''),
      );
      // The verifier package (protocol 0.38): the same files from both engines, apart from the
      // times in the report, the workbook, the README and the audit log, and the reference engine
      // verifies the native one.
      const exportVerifier = async (e: EngineClient) =>
        e.awaitJob<MethaneExportResult>(await e.exportMethane({ output: 'verifier-package' }));
      const sameEvidence = (a: MethaneExportResult, b: MethaneExportResult) => {
        expect(
          a.validation.checks.filter((c) => !c.ok),
          'native verifier checks',
        ).toEqual([]);
        expect([a.ok, b.ok]).toEqual([true, true]);
        expect(a.validation).toEqual(b.validation);
        expect(clockless(a.manifest)).toEqual(clockless(b.manifest));
        expect(readBack.methanePackage(a.bytes as Uint8Array, a.manifest).filter((c) => !c.ok)).toEqual([]);
        const evidence = (r: MethaneExportResult) =>
          r.manifest.files
            .filter((f) => !['report', 'workbook', 'readme', 'audit'].includes(f.role))
            .map((f) => [f.path, f.sha256]);
        expect(evidence(a)).toEqual(evidence(b));
        const text = (r: MethaneExportResult) => readme(r).replace(/^ {2}ogmp-reconciliation\.xlsx .*$/m, '');
        expect(text(a)).toBe(text(b));
      };
      const [vx, vy] = [await exportVerifier(nat.client), await exportVerifier(lite)];
      sameEvidence(vx, vy);
      expect(vx.manifest.files.map((f) => f.role)).toEqual([
        'report',
        'workbook',
        'reconciliation',
        'technologies',
        ...vx.manifest.datasets.map(() => 'rows'),
        ...[...new Set(vx.manifest.datasets.flatMap((d) => (d.source === null ? [] : [d.source.fileId])))].map(
          () => 'original',
        ),
        'readme',
        'audit',
      ]);
      expect(zipOf(vx).readText('reconciliation.json')).toBe(canonicalJson(adjusted as unknown as JsonValue));
      expect(vx.validation.checks.filter((c) => c.id === 'RB-JSON-CONTENT')).toHaveLength(4);
      expect(adjusted.sites.map((s) => ({ ...s, adjusted: null }))).toEqual(r.sites);
      expect(adjusted.totals).toEqual(r.totals);
      expect(adjusted.sites.filter((s) => s.adjusted !== null).map((s) => [s.site, s.adjusted?.adjustment])).toEqual([
        ['North', 1.25],
        ['Pad 9', 1.5],
        ['South', -0.75],
        ['Ünïcode Pad', 0.1],
      ]);
      expect(adjusted.sites.find((s) => s.site === 'Pad 9')?.adjusted?.inventory).toEqual({
        value: 1.5,
        low: 1.5,
        high: 1.5,
      });
      expect(adjusted.sites.find((s) => s.site === 'Ünïcode Pad')?.adjusted?.gap).toBeNull();
      // The totals after the adjustments add Pad 9, which its adjustment put in the inventory.
      expect(adjusted.adjustedTotals?.sites).toBe(5);
      // Another seed draws other ranges, and the same values.
      await both('another seed', async (e) =>
        (await e.decide(set({ ...settings, seed: 4_294_967_295 }, 'Seed check'))).map(content),
      );
      const [other] = await both('the other seed', reconcile);
      expect(other.sites.map((s) => s.measured?.value)).toEqual(r.sites.map((s) => s.measured?.value));
      expect(other.totals?.gap.low).not.toBe(r.totals?.gap.low);
      // Edits and exclusions change what the working stage gives.
      await both('edit', async (e) =>
        (
          await e.decide({
            kind: 'edit_cell',
            datasetId: inv,
            rowId: 7,
            columnId: 'c0',
            value: { text: 'East' },
            reason: 'The register names the site',
          })
        ).map(content),
      );
      await both('exclude', async (e) =>
        (await e.decide({ kind: 'exclude_rows', datasetId: survey, rows: [2], reason: 'Flare, not a leak' })).map(
          content,
        ),
      );
      await both('edited and excluded', reconcile);
      await both("the sites' rows, edited and excluded", (e) => rowsOf(e, ['North', 'East']));
      // A Reviewer reconciles too: it records nothing.
      await both('a reviewer', async (e) => {
        await e.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
        const result = await settled(() => reconcile(e));
        await e.setProfile({ ...PROFILE });
        return result;
      });
      // A technology in use stays in the library; a role column whose unit no longer fits leaves
      // its dataset unused.
      await both('refuses: remove a technology in use', (e) =>
        e.decide({ kind: 'set_technology', id: 'handheld-ogi', technology: null, reason: 'Not ours' } as Decision),
      );
      await both('a unit that no longer fits', async (e) =>
        (
          await e.decide({
            kind: 'override_detection',
            datasetId: ogi,
            columnId: 'c2',
            property: 'unit',
            value: 'kg',
            reason: 'The crew logs masses',
          })
        ).map(content),
      );
      const [unfit] = await both('with the unit', reconcile);
      expect(unfit.datasets.find((d) => d.datasetId === ogi)).toMatchObject({
        use: 'unused',
        counted: 0,
        problem: 'Column Leak is in kg, which is not a mass per unit of time.',
      });
      expect(unfit.sites.find((s) => s.site === 'West')?.status).toBe('not-measured');
      // Edited, excluded and unused rows: each rows file holds the working stage as the
      // reconciliation read it, and why a dataset is not used.
      const [ux, uy] = [await exportVerifier(nat.client), await exportVerifier(lite)];
      sameEvidence(ux, uy);
      const rowsFile = (r: MethaneExportResult, id: string) =>
        zipOf(r)
          .readText(r.manifest.files.find((f) => f.role === 'rows' && f.path.startsWith(`rows/${id}-`))?.path ?? '')
          .split('\r\n')
          .slice(1, -1);
      expect(rowsFile(ux, ogi).map((l) => l.split(',')[1])).toEqual(rowsFile(ux, ogi).map(() => 'not used'));
      expect(rowsFile(ux, ogi)[0]).toContain('Column Leak is in kg, which is not a mass per unit of time.');
      expect(rowsFile(ux, survey).filter((l) => l.startsWith('2,'))).toEqual([]);
      expect(rowsFile(ux, inv).find((l) => l.startsWith('7,'))).toContain(',East,');
      // Too many draws: the rows times the draws.
      await both('many draws', async (e) =>
        (await e.decide(set({ ...settings, iterations: 100_000 }, 'More'))).map(content),
      );
      const [refused] = await both('refuses: too many draws', reconcile);
      expect((refused as unknown as { message: string }).message).toMatch(/^The reconciliation would draw /);
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 120_000);

  it('works out operating hours from run signals as the TypeScript engine does, and refuses, reverts and exports them alike', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    // A year of readings to the millisecond, some at one time, some spaced, unlisted or empty, of
    // three tags whose sites a tag list names, before, in and after the period.
    const historian = ['Tag,Read at,State'];
    const said = ['RUN', 'STOP', ' RUN ', 'Tripped', 'RUN', 'STOP', '', 'Maintenance'];
    let clock = Date.UTC(2025, 11, 20);
    for (let i = 0; i < 3000; i++) {
      clock += ((i * 7919) % 1_800_001) * ((i * 31) % 7 === 0 ? 0 : 1);
      const at = new Date(clock).toISOString();
      historian.push(
        `${['C-1', 'C-2', 'P-9'][(i * 5) % 3] ?? ''},${at},${said[(i * i + (i % 5)) % said.length] ?? ''}`,
      );
    }
    const files: [string, string[]][] = [
      [
        'inventory.csv',
        ['Site,Source,Rate (kg/h)', 'North,Seal,2', 'South,Pump,1', 'East,Tank,1', 'West,Valve,1', 'Pad 9,Vent,3'],
      ],
      [
        'survey.csv',
        [
          'Site,Rate (kg/h),Day',
          ...['North,4', 'South,2', 'East,1', 'West,1', 'Pad 9,2.5', 'Hub,0'].map((s) => `${s},2026-01-05`),
        ],
      ],
      [
        'runs-a.csv',
        [
          'Site,Tag,Read at,Status,Power (kW),Load,On',
          'North,K-101,2025-12-31T20:00:00Z,Running,350.5,80,true',
          'North,K-101,2026-01-02T00:00:00Z,Stopped,0,0,false',
          'North,K-101,2026-01-05T12:00:00Z,Running,340.25,75,true',
          'North,K-102,2026-01-01T12:00:00Z,Running,410,90,true',
          'North,K-102,2026-01-03T00:00:00Z,Stopped,0,0,false',
          'North,K-102,2026-01-11T06:00:00Z,Running,405.5,88,true',
          'North,,2026-01-04T00:00:00Z,Running,1,1,true',
          'North,K-101,,Running,1,1,true',
          ',K-101,2026-01-04T00:00:00Z,Running,1,1,true',
        ],
      ],
      [
        'runs-b.csv',
        [
          'Site,Tag,Read at,Status',
          'North,K-101,2026-01-08T00:00:00Z,Stopped',
          'North,K-101,2026-01-09T00:00:00Z,Tripped',
          'North,K-101,2026-01-10T00:00:00Z,Stopped',
          'North,K-101,2026-01-10T00:00:00Z, Running ',
          'West,K-1,2026-01-03T00:00:00Z,Tripped',
          'West,K-1,2026-01-04T00:00:00Z,',
        ],
      ],
      // Readings of the sites themselves: East's two files follow one another, Pad 9's overlap.
      [
        'first.csv',
        [
          'Site,Read at,Status',
          'East,2026-01-01T00:00:00Z,on',
          'East,2026-01-04T00:00:00Z,off',
          'Pad 9,2026-01-01T00:00:00Z,on',
          'Pad 9,2026-01-06T00:00:00Z,off',
        ],
      ],
      [
        'second.csv',
        [
          'Site,Read at,Status',
          'Pad 9,2026-01-05T00:00:00Z,off',
          'Pad 9,2026-01-08T07:30:00.125Z,on',
          'Pad 9,2026-01-09T00:00:00Z,off',
          'East,2026-01-04T00:00:00Z,on',
          'East,2026-01-09T12:00:00Z,off',
        ],
      ],
      [
        'power.csv',
        [
          'Site,Day,Power (kW)',
          'South,2026-01-01,350.5',
          'South,2026-01-02,0',
          'South,2026-01-03,100',
          'South,2026-01-05,99.999',
          'South,2026-01-06,',
        ],
      ],
      ['hours.csv', ['Site,Day,Hours on (h)', 'East,2026-01-02,10', 'South,2026-01-07,10']],
      ['tags.csv', ['Tag,Site', 'C-1,Hub', 'C-2,Hub', 'P-9,South']],
      ['historian.csv', historian],
      ['states.csv', ['Site,Note,Code', ...stateRows()]],
    ];
    const none = { asset: null, source: null, rate: null, uncertainty: null, time: null, hours: null, wind: null };
    const role = (datasetId: string, r: unknown, reason = 'Per the operator') =>
      ({ kind: 'set_methane_role', datasetId, role: r, reason }) as Decision;
    const operations = (time: string | null, signal: unknown) => ({
      ...none,
      kind: 'operations',
      site: 'c0',
      time,
      technology: null,
      signal,
    });
    const states = { test: 'states', running: ['Running', 'Idle'], stopped: ['Stopped'] };
    const reconcile = async (e: EngineClient) => e.awaitJob<Reconciliation>(await e.reconcile());
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Runs', profile: { ...PROFILE } });
      const ids: Record<string, string> = {};
      for (const [name, lines] of files) {
        const bytes = new TextEncoder().encode(`${lines.join('\n')}\n`);
        const [id] = await both(`import ${name}`, async (e) => {
          const ds = await e.awaitJob<DatasetSummary>(await e.importFile({ kind: 'bytes', bytes, name }));
          return ds.id;
        });
        ids[name.replace('.csv', '')] = id;
      }
      const id = (name: string) => ids[name] ?? '';
      const a = id('runs-a');

      // The states a column holds, or why it can hold none.
      for (const [name, column] of [
        ['runs-a', 'c3'],
        ['runs-a', 'c4'],
        ['runs-a', 'c5'],
        ['runs-a', 'c6'],
        ['runs-a', 'c2'],
        ['runs-b', 'c3'],
        ['historian', 'c2'],
        ['states', 'c1'],
        ['states', 'c2'],
        ['power', 'c1'],
        ['states', 'c99'],
      ] as const) {
        await both(`the states of ${name} ${column}`, (e) => e.getColumnStates(id(name), column));
      }
      await both('the states of no dataset', (e) => e.getColumnStates('ds99', 'c0'));
      const [listed] = await both('many states', (e) => e.getColumnStates(id('states'), 'c1'));
      expect([listed.states.length, listed.count, listed.empty]).toEqual([200, 10_000, 1]);
      expect(listed.states[0]).toEqual({ state: 'Note 3', rows: 3 });

      // Every role a run signal does not fit.
      const signal = (over: Record<string, unknown> = {}) =>
        operations('c2', { column: 'c3', equipment: 'c1', condition: states, ...over });
      const kw = (over: Record<string, unknown> = {}) =>
        signal({ column: 'c4', condition: { test: 'above', value: 100, unit: 'kW', ...over } });
      for (const [what, r] of [
        ['a signal of null', operations('c2', null)],
        ['a signal of text', operations('c2', 'c3')],
        ['no equipment or condition', operations('c2', { column: 'c3' })],
        ['an unknown member', signal({ units: 1, alpha: 2 })],
        ['a column of nothing', signal({ column: '' })],
        ['a column not text', signal({ column: 3 })],
        ['equipment not text', signal({ equipment: 3 })],
        ['equipment of nothing', signal({ equipment: '' })],
        ['a condition of text', signal({ condition: 'Running' })],
        ['a condition of a list', signal({ condition: [] })],
        ['no test', signal({ condition: {} })],
        ['an unknown test', signal({ condition: { test: 'is' } })],
        ['no stopped states', signal({ condition: { test: 'states', running: ['Running'] } })],
        ['no value', signal({ condition: { test: 'above', unit: null } })],
        ['states and a value', signal({ condition: { ...states, value: 3 } })],
        ['running states of text', signal({ condition: { ...states, running: 'Running' } })],
        ['stopped states of numbers', signal({ condition: { ...states, stopped: [0] } })],
        ['no states', signal({ condition: { ...states, running: [], stopped: [] } })],
        [
          'too many states',
          signal({ condition: { ...states, running: Array.from({ length: 200 }, (_, i) => `S${i}`) } }),
        ],
        ['a state with a space', signal({ condition: { ...states, running: [' Running'] } })],
        ['an empty state', signal({ condition: { ...states, stopped: [''] } })],
        ['a long state', signal({ condition: { ...states, running: ['𝔘'.repeat(101)] } })],
        ['a state twice', signal({ condition: { ...states, running: ['Stopped'] } })],
        ['no number', kw({ value: '100' })],
        ['a value of null', kw({ value: null })],
        ['a unit of nothing', kw({ unit: '' })],
        ['a unit not text', kw({ unit: 3 })],
        ['an inventory', { ...signal(), kind: 'inventory', source: 'c1', time: null }],
        ['measurements', { ...signal(), kind: 'measurements', technology: 'aerial-lidar' }],
        ['hours too', { ...signal(), hours: 'c5' }],
        ['no time', { ...signal(), time: null }],
        ['no site', { ...signal(), site: null }],
        ['no hours and no signal', { ...signal(), signal: undefined }],
        ['states of numbers', signal({ column: 'c4' })],
        ['states of times', { ...signal({ column: 'c2' }), time: 'c1' }],
        ['states of the same time', signal({ column: 'c2' })],
        ['no threshold unit', kw({ unit: null })],
        ['another threshold unit', kw({ unit: 'hp' })],
        ['a unit the column lacks', signal({ column: 'c5', condition: { test: 'at-least', value: 5, unit: '%' } })],
        ['a threshold of text', signal({ condition: { test: 'above', value: 0, unit: null } })],
        ['a threshold of true and false', signal({ column: 'c6', condition: { test: 'below', value: 1, unit: null } })],
        ['equipment of numbers', signal({ equipment: 'c4' })],
        ['equipment of true and false', signal({ equipment: 'c6' })],
        ['the site as equipment', signal({ equipment: 'c0' })],
        ['the readings as equipment', signal({ equipment: 'c3' })],
        ['a time of text', { ...signal(), time: 'c1' }],
        ['an unknown column', signal({ column: 'c99' })],
        ['unknown equipment', signal({ equipment: 'c98' })],
      ] as const) {
        const [refused] = await both(`refuses: ${what}`, (e) => e.decide(role(a, r)));
        expect(refused, what).toMatchObject({ message: expect.any(String), fix: expect.any(String) });
      }

      // The tag list names each compressor's site.
      const join: StepInput = {
        kind: 'join',
        datasetId: id('tags'),
        keys: [{ left: 'c0', right: 'c0' }],
        columns: [{ column: 'c1', name: 'Site' }],
      };
      await both('the join', async (e) => {
        await e.awaitJob<unknown>(await e.applyStep(id('historian'), join, 'Which site each is at'));
        return (await e.getSchema(id('historian'))).columns.map((c) => c.id);
      });
      const site = (await lite.getSchema(id('historian'))).columns.find((c) => c.name === 'Site')?.id ?? '';
      const on = (running: string[], stopped: string[]) => ({ test: 'states', running, stopped });
      const given: [string, unknown][] = [
        ['inventory', { ...none, kind: 'inventory', site: 'c0', source: 'c1', rate: 'c2', technology: null }],
        ['survey', { ...none, kind: 'measurements', site: 'c0', rate: 'c1', time: 'c2', technology: 'aerial-lidar' }],
        [
          'runs-a',
          {
            ...signal(),
            signal: {
              condition: { stopped: ['Stopped'], running: ['Running', 'Idle'], test: 'states' },
              equipment: 'c1',
              column: 'c3',
            },
          },
        ],
        ['runs-b', signal()],
        ['first', operations('c1', { column: 'c2', equipment: null, condition: on(['on'], ['off']) })],
        ['second', operations('c1', { column: 'c2', equipment: null, condition: on(['on'], ['off']) })],
        [
          'power',
          operations('c1', { column: 'c2', equipment: null, condition: { test: 'at-least', value: 100, unit: 'kW' } }),
        ],
        ['hours', { ...none, kind: 'operations', site: 'c0', time: 'c1', hours: 'c2', technology: null }],
        [
          'historian',
          { ...operations('c1', { column: 'c2', equipment: 'c0', condition: on(['RUN'], ['STOP']) }), site },
        ],
      ];
      for (const [name, r] of given) {
        await both(`the role of ${name}`, async (e) => (await e.decide(role(id(name), r))).map(content));
      }
      await both('refuses: unchanged', (e) => e.decide(role(a, signal())));
      const order = new Map<string, string>();
      const roles = async (e: EngineClient) => (await e.getProject()).datasets.map((d) => d.methaneRole);
      const [recorded] = await both('the roles', roles);
      orderDifferences(recorded, await roles(lite), 'role', order);
      expect(recorded[2]?.signal?.condition).toEqual({ ...states, running: ['Idle', 'Running'] });
      expect(recorded.map((r) => r !== null && 'signal' in r)).toEqual([
        false,
        false,
        true,
        true,
        true,
        true,
        true,
        false,
        false,
        true,
        false,
      ]);

      // Its step stays while the role names its column.
      const stepOf = async (e: EngineClient) =>
        (await e.getProject()).datasets.find((d) => d.id === id('historian'))?.steps.at(-1) as unknown as {
          id: string;
          seq: number;
        };
      await both('refuses: removing the join', async (e) =>
        e.removeStep(id('historian'), (await stepOf(e)).id, 'Not wanted'),
      );
      await both('refuses: reverting the join', async (e) =>
        e.decide({ kind: 'revert', seq: (await stepOf(e)).seq, reason: 'Not wanted' }),
      );

      const settings = { from: '2026-01-01', to: '2026-01-10', inventoryUncertainty: 30, iterations: 500, seed: 7 };
      await both('the settings', async (e) =>
        (await e.decide({ kind: 'set_reconciliation', settings, reason: 'The first ten days of 2026' })).map(content),
      );
      const [r] = await both('the reconciliation', reconcile);
      orderDifferences(r, await reconcile(lite), 'reconciliation', order);
      const hours = (name: string) => {
        const s = r.sites.find((x) => x.site === name);
        return [s?.operatingHours, s?.unknownHours];
      };
      // By hand: North as in the TypeScript engine's own tests. East's one record runs for days 1 to 3
      // and from day 4 to noon on day 9, and its row adds ten hours; its last reading says nothing of
      // the day and a half after it. Pad 9's two records overlap, so they are of two pieces of
      // equipment: one runs for days 1 to 5, the other from 07:30:00.125 on day 8 to its end, and no
      // more is known of both. West's readings never say.
      expect(hours('North')).toEqual([108, 48]);
      expect(hours('East')).toEqual([72 + 132 + 10, 36]);
      const late = (16.5 * 3_600_000 - 125) / 3_600_000;
      expect(hours('Pad 9')).toEqual([120 + late, 120 - late]);
      expect(hours('West')).toEqual([null, 240]);
      expect(r.sites.find((s) => s.site === 'Hub')?.operatingHours).toBeGreaterThan(100);
      const [rows] = await both("the sites' rows", async (e) => {
        const out: ReconciliationSiteRows[] = [];
        for (const s of [...r.sites.map((x) => x.site), 'Nowhere']) out.push(await e.getReconciliationSite(s));
        return out;
      });
      orderDifferences(rows, await Promise.all(rows.map((x) => lite.getReconciliationSite(x.site))), 'rows', order);
      expect(rows.map((x) => [x.site, x.signals?.equipmentCount ?? null])).toEqual([
        ['East', 2],
        ['Hub', 2],
        ['North', 3],
        ['Pad 9', 2],
        ['South', 2],
        ['West', 1],
        ['Nowhere', null],
      ]);

      // The verifier package holds all three outputs, the rows and the source files.
      const exported = async (e: EngineClient) =>
        e.awaitJob<MethaneExportResult>(await e.exportMethane({ output: 'verifier-package' }));
      const samePackage = async (what: string) => {
        const [x, y] = [await exported(nat.client), await exported(lite)];
        expect(
          x.validation.checks.filter((c) => !c.ok),
          what,
        ).toEqual([]);
        expect(x.validation, what).toEqual(y.validation);
        expect(schemas.methaneExportManifest.safeParse(x.manifest).error?.issues ?? []).toEqual([]);
        expect(readBack.methanePackage(x.bytes as Uint8Array, x.manifest).filter((c) => !c.ok)).toEqual([]);
        const time = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{3}Z)?/g;
        const parts = (p: MethaneExportResult) => {
          const zip = readZip(p.bytes as Uint8Array);
          const book = zip.read('ogmp-reconciliation.xlsx');
          const dated = ['report', 'workbook', 'readme', 'audit'];
          return {
            manifest: {
              ...p.manifest,
              createdAt: '',
              auditHead: p.manifest.auditHead.seq,
              files: p.manifest.files.map((f) => [f.path, f.role, dated.includes(f.role) ? '' : f.sha256]),
            },
            report: readPdf(zip.read('reconciliation.pdf')).pages.map((page) =>
              page.texts.map((t) => ({ ...t, text: t.text.replace(time, '<time>') })),
            ),
            sheets: openWorkbook(book).sheets.map((s) => [
              s.name,
              (workbookSheet(book, s.name) ?? []).map((row) =>
                row.map((v) =>
                  typeof v === 'string'
                    ? v.replace(time, '<time>')
                    : v !== null && typeof v === 'object'
                      ? '<time>'
                      : v,
                ),
              ),
            ]),
            readme: zip
              .readText('README.txt')
              .replace(time, '<time>')
              .replace(/^ {2}(reconciliation\.pdf|ogmp-reconciliation\.xlsx|audit\.jsonl) .*$/gm, '  $1'),
          };
        };
        const [px, py] = [parts(x), parts(y)];
        expect(px.manifest, what).toEqual(py.manifest);
        orderDifferences(px.manifest, py.manifest, 'manifest', order);
        expect(px.report, what).toEqual(py.report);
        expect(px.sheets, what).toEqual(py.sheets);
        expect(px.readme, what).toBe(py.readme);
        return { manifest: x.manifest, zip: readZip(x.bytes as Uint8Array) };
      };
      const full = await samePackage('the verifier package');
      expect(full.manifest.datasets.map((d) => d.runSignal?.column ?? null)).toEqual([
        null,
        null,
        'Status',
        'Status',
        'Status',
        'Status',
        'Power',
        null,
        'State',
      ]);
      expect(
        full.zip
          .readText(`rows/${id('runs-b')}-runs-b.csv`)
          .split('\r\n')
          .slice(1, 7)
          .map((l) => l.split(',').slice(1, 9)),
      ).toEqual([
        ['counted', 'North', 'not running', '2026-01-08', '', '24', '', ''],
        ['counted', 'North', 'state not known', '2026-01-09', '', '24', '', ''],
        ['left out', 'North', '', '', '', '', '', 'another reading at the same time'],
        ['counted', 'North', 'running', '2026-01-10', '', '0', '', ''],
        ['counted', 'West', 'state not known', '2026-01-03', '', '24', '', ''],
        ['counted', 'West', 'state not known', '2026-01-04', '', '0', '', ''],
      ]);

      // Edits, exclusions and a unit that no longer fits change what the readings say.
      for (const d of [
        {
          kind: 'edit_cell',
          datasetId: id('runs-b'),
          rowId: 1,
          columnId: 'c3',
          value: { text: 'Idle' },
          reason: 'Per the log book',
        },
        { kind: 'exclude_rows', datasetId: id('second'), rows: [0], reason: 'A test of the panel' },
        { kind: 'exclude_rows', datasetId: id('historian'), rows: [100, 101, 102, 103], reason: 'A test of the panel' },
        {
          kind: 'override_detection',
          datasetId: id('power'),
          columnId: 'c2',
          property: 'unit',
          value: 'MW',
          reason: 'Per the drive',
        },
      ] as Decision[]) {
        await both(d.kind, async (e) => (await e.decide(d)).map(content));
      }
      const [changed] = await both('the reconciliation after them', reconcile);
      expect(changed.datasets.find((d) => d.datasetId === id('power'))?.problem).toBe(
        'Column Power is in MW, and its threshold is in kW.',
      );
      await both("the sites' rows after them", async (e) => {
        const out: ReconciliationSiteRows[] = [];
        for (const s of changed.sites) out.push(await e.getReconciliationSite(s.site));
        return out;
      });
      await samePackage('the verifier package after them');

      // With no role the join goes, and then the role that named its column cannot come back.
      const [paused] = await both('no role', async (e) => (await e.decide(role(id('historian'), null))).map(content));
      await both('the join goes', async (e) =>
        content(await e.removeStep(id('historian'), (await stepOf(e)).id, 'Not wanted')),
      );
      const [gone] = await both('refuses: the role that named its column', (e) =>
        e.decide({ kind: 'revert', seq: paused?.[0]?.seq ?? 0, reason: 'Wanted again' }),
      );
      expect(gone).toMatchObject({ code: 'INVALID_INPUT' });
      // A threshold in place of the states, and the states back.
      const [threshold] = await both('a threshold', async (e) =>
        (await e.decide(role(a, kw({ value: 0 }), 'Any power means running'))).map(content),
      );
      await both('the reconciliation by power', reconcile);
      await both('the states again', async (e) =>
        (await e.decide({ kind: 'revert', seq: threshold?.[0]?.seq ?? 0, reason: 'Back to the status' })).map(content),
      );
      expect([...order.values()]).toEqual([]);

      // Each engine opens the other's project file to the same roles and hours.
      const [expected, last] = [await roles(lite), await reconcile(lite)];
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      const liteSaved = await lite.awaitJob<SaveResult>(await lite.saveProject());
      const bytes = saved.bytes as Uint8Array;
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const { opened } = await openNatively(bytes);
      const { opened: openedLite } = await openNatively(liteSaved.bytes as Uint8Array);
      try {
        await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
        );
        for (const e of [opened.client, openedLite.client, opener]) {
          expect(await roles(e)).toEqual(expected);
          expect(await reconcile(e)).toEqual(last);
        }
      } finally {
        stopNative(opened);
        stopNative(openedLite);
        opener.close();
      }
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 120_000);

  it('checks the coverage rules of the OGMP pack and of installed packs over a reconciliation as the TypeScript engine does', async () => {
    const acme = publisherKey();
    const policyText = JSON.stringify({
      format: 'tracewell-policy',
      formatVersion: '0.1',
      trustedKeys: [{ name: 'ACME', publicKey: acme.publicKey }],
    });
    const dir = mkdtempSync(join(tmpdir(), 'tw-policy-'));
    const policyPath = join(dir, 'tracewell-policy.json');
    writeFileSync(policyPath, policyText);
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad', '--policy', policyPath]);
    const lite = engineWithPolicy(parsePolicy(policyText));
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const csv = (lines: string[]) => new TextEncoder().encode(`${lines.join('\n')}\n`);
    const files: [string, Uint8Array][] = [
      [
        'inventory.csv',
        csv([
          'Site,Source,Rate (kg/h)',
          'Alpha,Tank,1.0',
          'Bravo,Tank,0.5',
          'Charlie,Tank,2.0',
          'Delta,Tank,3.0',
          'Golf,Tank,1.0',
        ]),
      ],
      [
        'survey.csv',
        csv([
          'Site,Source,Rate (kg/h),Day',
          'Alpha,Tank,9.0,2026-03-01',
          'Bravo,Tank,,2026-03-01',
          'Bravo,Tank,0,2026-06-01',
          'Golf,Tank,1.1,2026-03-01',
          'Golf,Tank,0.9,2026-06-01',
          'Golf,Tank,1.0,2026-09-01',
          'Echo,Tank,4.0,2026-03-01',
        ]),
      ],
      ['satellite.csv', csv(['Site,Rate (t/d),Overpass', 'Foxtrot,9.6,2026-07-01', 'Alpha,7.2,2026-07-02'])],
    ];
    const role = (datasetId: string, r: unknown) =>
      ({ kind: 'set_methane_role', datasetId, role: r, reason: 'Per the operator inventory' }) as Decision;
    const none = { asset: null, source: null, rate: null, uncertainty: null, time: null, hours: null, wind: null };
    const file = (text: string) => ({
      kind: 'bytes' as const,
      bytes: new TextEncoder().encode(text),
      name: 'pack.twrules',
    });
    const rule = (id: string, check: unknown, message: string) => ({
      id,
      version: '1.0.0',
      title: `Coverage ${id}`,
      category: 'completeness',
      severity: 'error',
      appliesTo: { dataset: true },
      check,
      message,
      explanation: 'What the operator standard MR-7 asks for.',
      source: 'MR-7 section 2',
    });
    const coverage = {
      id: 'acme.coverage',
      version: '1.0.0',
      title: 'ACME coverage',
      source: 'ACME internal standard MR-7',
      rules: [
        rule(
          'ACME-C1',
          { kind: 'site_sampling', minimums: [{ sites: 10, percent: 100 }] },
          '{measured} of {count} measured; {needed} wanted ({minimum}%).',
        ),
        rule('ACME-C2', { kind: 'site_follow_up', minVisits: 3 }, '{site}: {visits} visits, {minVisits} wanted.'),
        rule('ACME-C3', { kind: 'site_threshold' }, '{site}: nothing seen above {threshold} kg/h.'),
        rule('ACME-C4', { kind: 'site_screening' }, '{site}: {count} screening detections alone.'),
        { ...PACK.rules[0], id: 'ACME-C5' },
      ],
    };
    const reconcile = async (e: EngineClient) => e.awaitJob<Reconciliation>(await e.reconcile());
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Coverage', profile: { ...PROFILE } });
      const ids: string[] = [];
      for (const [name, bytes] of files) {
        const [id] = await both(`import ${name}`, async (e) => {
          const ds = await e.awaitJob<DatasetSummary>(await e.importFile({ kind: 'bytes', bytes, name }));
          return ds.id;
        });
        ids.push(id);
      }
      const [inv, survey, satellite] = ids as [string, string, string];
      for (const [what, d] of [
        [
          'inventory',
          role(inv, { ...none, kind: 'inventory', site: 'c0', source: 'c1', rate: 'c2', technology: null }),
        ],
        [
          'survey',
          role(survey, {
            ...none,
            kind: 'measurements',
            site: 'c0',
            source: 'c1',
            rate: 'c2',
            time: 'c3',
            technology: 'aerial-lidar',
          }),
        ],
        [
          'satellite',
          role(satellite, {
            ...none,
            kind: 'measurements',
            site: 'c0',
            rate: 'c1',
            time: 'c2',
            technology: 'satellite-point-source',
          }),
        ],
        [
          'settings',
          {
            kind: 'set_reconciliation',
            settings: { from: '2026-01-01', to: '2026-12-31', inventoryUncertainty: 30, iterations: 1000, seed: 3 },
            reason: 'The 2026 reporting year',
          },
        ],
      ] as const) {
        await both(what, async (e) => (await e.decide(d as Decision)).map(content));
      }
      const [r] = await both('with the OGMP pack', reconcile);
      expect(r.sites.map((s) => [s.site, s.status, s.agreement, s.visits])).toEqual([
        ['Alpha', 'compared', 'higher', 1],
        ['Bravo', 'compared', 'agree', 2],
        ['Charlie', 'not-measured', null, 0],
        ['Delta', 'not-measured', null, 0],
        ['Echo', 'not-in-inventory', null, 1],
        ['Foxtrot', 'screening-only', null, 0],
        ['Golf', 'compared', 'agree', 3],
      ]);
      expect(r.coverage.checks.map((c) => [c.ruleId, c.findings.map((f) => f.message)])).toEqual([
        ['TW-OGMP-001', []],
        [
          'TW-OGMP-002',
          [
            "Alpha: the gap's 95% range does not include zero, and the site was measured on fewer than 2 visits in the period.",
          ],
        ],
        [
          'TW-OGMP-003',
          [
            "Bravo: every site-level measurement in the period is a non-detect, and the lowest detection threshold among them, 3 kg/h, is above the site's inventory.",
          ],
        ],
        ['TW-OGMP-004', ['Foxtrot has detections by screening in the period, but no site-level measurement.']],
      ]);
      // An installed pack's coverage rules come after the OGMP pack's; a pack with none adds none.
      const install = async (e: EngineClient, pack: unknown, reason = 'Methane reporting standard MR-7') =>
        (await e.installRulePack(file(signPack(pack, acme.privateKey, 'ACME Ltd')), reason)).map(content);
      await both('install a pack with coverage rules', (e) => install(e, coverage));
      await both('install a pack with none', (e) => install(e, PACK));
      const [installed] = await both('with the installed packs', reconcile);
      expect(installed.coverage.packs.map((p) => [p.id, p.version])).toEqual([
        ['tracewell.ogmp', '0.1.0'],
        ['acme.coverage', '1.0.0'],
      ]);
      expect(installed.coverage.checks.slice(4).map((c) => [c.ruleId, c.findings.map((f) => f.message)])).toEqual([
        ['ACME-C1', ['3 of 5 measured; 5 wanted (100%).']],
        ['ACME-C2', ['Alpha: 1 visits, 3 wanted.']],
        ['ACME-C3', ['Bravo: nothing seen above 3 kg/h.']],
        ['ACME-C4', ['Foxtrot: 1 screening detections alone.']],
      ]);
      expect(installed.sites).toEqual(r.sites);
      // A newer version takes the pack's place at the end of the install order.
      const newer = { ...coverage, version: '1.1.0', rules: coverage.rules.slice(1, 2) };
      await both('upgrade the pack', (e) => install(e, newer, 'MR-7, 2026 revision'));
      const [upgraded] = await both('with the upgraded pack', reconcile);
      expect(upgraded.coverage.packs.map((p) => [p.id, p.version])).toEqual([
        ['tracewell.ogmp', '0.1.0'],
        ['acme.coverage', '1.1.0'],
      ]);
      expect(upgraded.coverage.checks.map((c) => c.ruleId)).toEqual([
        'TW-OGMP-001',
        'TW-OGMP-002',
        'TW-OGMP-003',
        'TW-OGMP-004',
        'ACME-C2',
      ]);
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('reconciles the measurements attributed to a site as the TypeScript engine does, to the bit', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const csv = (lines: string[]) => new TextEncoder().encode(`${lines.join('\n')}\n`);
    // The plumes of the browser tests, then 600 more around North, South and the two units: winds
    // from every direction or none, non-detects, rows naming North, rows with no position, and
    // days into 2027, outside the period.
    const plumes = [
      'Site,Rate (kg/h),Detected at,Wind direction,Latitude,Longitude',
      ',4.0,2026-03-02T10:00:00Z,0,57.0993,-2.1000',
      ',2.5,2026-03-02T10:05:00Z,180,57.0993,-2.1000',
      ',3.1,2026-03-02T10:10:00Z,,57.0993,-2.1000',
      ',1.2,2026-03-02T10:15:00Z,90,57.1001,-2.1000',
      ',6.0,2026-03-02T10:20:00Z,200,57.2000,-2.1000',
      ',0.8,2026-03-02T10:25:00Z,90,57.0990,-2.1000',
      ',2.2,2026-03-02T10:30:00Z,270,,',
      ',1.9,2026-03-02T10:35:00Z,400,57.1000,-2.1001',
      'North,5.0,2026-03-02T10:40:00Z,0,57.1000,-2.1000',
    ];
    for (let i = 0; i < 600; i++) {
      const lat = 57.0985 + (((i * 7919) % 1000) / 1000) * 0.003;
      const lon = -2.1 + ((((i * 104_729) % 1000) - 500) / 1000) * 0.006;
      const at = new Date(Date.UTC(2026, 0, 1) + ((i * 37) % 400) * 86_400_000 + (i % 24) * 3_600_000);
      const wind = i % 11 === 0 ? '' : String((i * 53) % 360);
      const rate = i % 7 === 0 ? '0' : String(((i * 13) % 50) / 10);
      const site = i % 41 === 0 ? 'North' : '';
      const position = i % 59 === 0 ? ',' : `${lat.toFixed(6)},${lon.toFixed(6)}`;
      plumes.push(`${site},${rate},${at.toISOString()},${wind},${position}`);
    }
    const files: [string, Uint8Array][] = [
      [
        'equipment.csv',
        csv([
          'Site,Asset,Source,Latitude,Longitude',
          'North,Compressor,K-101 seal,57.1000,-2.1000',
          'North,Tank farm,Tank T-1,57.1003,-2.1000',
          ' South ,Wellpad,W7 pneumatic,57.0985,-2.1000',
          'Ｕnit 7,,,57.1000,-2.0975',
          '𝔘nit 7,,,57.1000,-2.0975',
        ]),
      ],
      ['plumes.csv', csv(plumes)],
      // A satellite names no site: detections north-west of North, out of the units' reach, near
      // nothing, south of South, a non-detect, one in 2027 and one with no position.
      [
        'satellite.csv',
        csv([
          'Rate (kg/h),Overpass,Latitude,Longitude',
          '300,2026-04-01,57.1010,-2.1010',
          '250,2026-05-01,58.0000,-2.1000',
          ',2026-05-01,57.1010,-2.1010',
          '400,2026-06-01,57.0975,-2.1000',
          '120,2027-02-01,57.1010,-2.1010',
          '90,2026-07-01,,',
        ]),
      ],
      // Grid coordinates whose system is not known: no row can be placed.
      [
        'grid.csv',
        csv([
          'Site,Easting,Northing,Rate (kg/h),Day',
          ',651409.903,313177.270,1.0,2026-03-01',
          'North,651500,313200,2.0,2026-03-01',
        ]),
      ],
      [
        'inventory.csv',
        csv([
          'Site,Source,Rate (kg/h)',
          'North,K-101 seal,2.0',
          'North,Tank T-1,1.0',
          'South,W7 pneumatic,0.5',
          'Ｕnit 7,Tank,0.3',
          '𝔘nit 7,Tank,0.3',
        ]),
      ],
    ];
    const role = (datasetId: string, r: unknown) =>
      ({ kind: 'set_methane_role', datasetId, role: r, reason: 'From the GIS team' }) as Decision;
    const none = {
      asset: null,
      source: null,
      rate: null,
      uncertainty: null,
      time: null,
      hours: null,
      wind: null,
      technology: null,
    };
    const attribution = (settings: unknown, reason: string) =>
      ({ kind: 'set_attribution', settings, reason }) as Decision;
    const reconcile = async (e: EngineClient) => e.awaitJob<Reconciliation>(await e.reconcile());
    const attribute = async (e: EngineClient) => e.awaitJob<Attribution>(await e.attribute());
    const rowsOf = async (e: EngineClient, names: string[]) => {
      const out: ReconciliationSiteRows[] = [];
      for (const name of names) out.push(await e.getReconciliationSite(name));
      return out;
    };
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Methane', profile: { ...PROFILE } });
      const ids: string[] = [];
      for (const [name, bytes] of files) {
        const [id] = await both(`import ${name}`, async (e) => {
          const ds = await e.awaitJob<DatasetSummary>(await e.importFile({ kind: 'bytes', bytes, name }));
          return ds.id;
        });
        ids.push(id);
      }
      const [equipment, plumesId, satellite, grid, inventory] = ids as [string, string, string, string, string];
      for (const [what, d] of [
        ['equipment', role(equipment, { ...none, kind: 'locations', site: 'c0', asset: 'c1', source: 'c2' })],
        [
          'plumes',
          role(plumesId, {
            ...none,
            kind: 'measurements',
            site: 'c0',
            rate: 'c1',
            time: 'c2',
            wind: 'c3',
            technology: 'aerial-lidar',
          }),
        ],
        [
          'satellite',
          role(satellite, {
            ...none,
            kind: 'measurements',
            site: null,
            rate: 'c0',
            time: 'c1',
            technology: 'satellite-point-source',
          }),
        ],
        [
          'grid',
          role(grid, { ...none, kind: 'measurements', site: 'c0', rate: 'c3', time: 'c4', technology: 'aerial-lidar' }),
        ],
        ['inventory', role(inventory, { ...none, kind: 'inventory', site: 'c0', source: 'c1', rate: 'c2' })],
        [
          'settings',
          {
            kind: 'set_reconciliation',
            settings: { from: '2026-01-01', to: '2026-12-31', inventoryUncertainty: 30, iterations: 1000, seed: 3 },
            reason: 'The 2026 reporting year',
          },
        ],
      ] as const) {
        await both(what, async (e) => (await e.decide(d as Decision)).map(content));
      }
      // Without attribution settings, plumes naming no site are left out, and a dataset with no site
      // column is not used.
      const [before] = await both('the reconciliation without attribution settings', reconcile);
      expect(before.attribution).toBeNull();
      expect(before.datasets.map((d) => [d.name, d.use, d.problem])).toEqual([
        ['plumes', 'measurements', null],
        ['satellite', 'unused', 'Measurements with no site column need attribution settings to be reconciled.'],
        ['grid', 'measurements', null],
        ['inventory', 'inventory', null],
      ]);
      expect(before.datasets[0]?.skipped[0]).toEqual({ reason: 'no-site', rows: 8 + 600 - 15 });
      await both('the attribution settings', async (e) =>
        (await e.decide(attribution({ radius: 200, near: 50, windTolerance: 45 }, 'The aerial survey of 2026'))).map(
          content,
        ),
      );
      const [r] = await both('the reconciliation with attribution settings', reconcile);
      expect(r.attribution).toEqual({ settings: { radius: 200, near: 50, windTolerance: 45 }, places: 5 });
      expect(r.datasets.map((d) => [d.name, d.use])).toEqual([
        ['plumes', 'measurements'],
        ['satellite', 'screening'],
        ['grid', 'measurements'],
        ['inventory', 'inventory'],
      ]);
      expect(r.datasets[2]?.skipped).toEqual([{ reason: 'not-placed', rows: 1 }]);
      // What the reconciliation left out by its attribution is what the attribution says of the
      // same rows, in both engines.
      const [a] = await both('the attribution', attribute);
      for (const name of ['plumes', 'satellite', 'grid']) {
        const of = r.datasets.find((d) => d.name === name);
        const left = (reason: string) => of?.skipped.find((s) => s.reason === reason)?.rows ?? 0;
        const by = a.datasets.find((d) => d.name === name);
        expect([left('ambiguous'), left('unattributed'), left('not-placed')], name).toEqual([
          by?.ambiguous,
          by?.unattributed,
          by?.noPosition,
        ]);
        const noted = of?.notes.find((n) => n.note === 'attributed')?.rows ?? 0;
        expect(noted, name).toBeLessThanOrEqual(by?.attributed ?? 0);
      }
      const plumesUse = r.datasets[0];
      expect(plumesUse?.skipped.map((s) => s.reason)).toEqual([
        'ambiguous',
        'unattributed',
        'not-placed',
        'outside-period',
      ]);
      expect(r.sites.map((s) => [s.site, s.status])).toEqual([
        ['North', 'compared'],
        ['South', 'compared'],
        ['𝔘nit 7', 'not-measured'],
        ['Ｕnit 7', 'not-measured'],
      ]);
      expect(r.sites[0]?.screening).toBe(1);
      expect(r.sites[1]?.screening).toBe(1);
      // Each site's rows, the same in both engines, add up to its result, and the rows attributed
      // to the sites are those the datasets say were.
      const [siteRows] = await both("the sites' rows", (e) =>
        rowsOf(
          e,
          r.sites.map((s) => s.site),
        ),
      );
      let groupsAttributed = 0;
      let detectionsAttributed = 0;
      for (const [i, s] of r.sites.entries()) {
        const rows = siteRows[i] as ReconciliationSiteRows;
        expect(rows.visitCount, s.site).toBe(s.visits);
        expect(
          rows.visits.reduce((n, v) => n + v.rows, 0),
          s.site,
        ).toBe(s.measurements);
        if (s.measured !== null) {
          const mean = rows.visits.reduce((sum, v) => sum + v.rate, 0) / rows.visits.length;
          expect(mean * s.operatingFraction, s.site).toBe(s.measured.value);
        }
        for (const v of rows.visits) for (const g of v.groups) groupsAttributed += g.attributed;
        detectionsAttributed += rows.detections.filter((d) => d.attributed).length;
      }
      const notes = (name: string) =>
        r.datasets.find((d) => d.name === name)?.notes.find((n) => n.note === 'attributed')?.rows ?? 0;
      expect(groupsAttributed).toBe(notes('plumes'));
      expect(groupsAttributed).toBeGreaterThan(100);
      // The satellite's non-detect is attributed and counted, but detects nothing.
      expect(detectionsAttributed).toBe(notes('satellite') - 1);
      expect(siteRows[0]?.detections.map((d) => [d.datasetId, d.rowId, d.rate, d.attributed])).toEqual([
        [satellite, 0, 300, true],
      ]);
      expect(siteRows[1]?.detections.map((d) => [d.rowId, d.attributed])).toEqual([[3, true]]);
      expect(siteRows[0]?.skipped.find((s) => s.datasetId === satellite)).toEqual({
        datasetId: satellite,
        reason: 'outside-period',
        rows: 1,
        rowIds: [4],
      });
      // South's wellpad is a source, so the plumes attributed to it join its group.
      expect(
        siteRows[1]?.visits.flatMap((v) => v.groups.filter((g) => g.attributed > 0).map((g) => g.source)),
      ).toContain('W7 pneumatic');
      // A Reviewer reconciles too, and a narrower radius and tolerance attribute fewer.
      await both('a reviewer', async (e) => {
        await e.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
        const result = await settled(() => reconcile(e));
        await e.setProfile({ ...PROFILE });
        return result;
      });
      await both('narrower settings', async (e) =>
        (await e.decide(attribution({ radius: 60, near: 20, windTolerance: 20 }, 'Tighter'))).map(content),
      );
      const [narrow] = await both('the reconciliation with narrower settings', reconcile);
      expect(notes('plumes')).toBeGreaterThan(
        narrow.datasets[0]?.notes.find((n) => n.note === 'attributed')?.rows ?? 0,
      );
      await both("the sites' rows with narrower settings", (e) => rowsOf(e, ['North', 'South']));
      // An edit moves a plume, and its wind, onto the wellpad's line.
      await both('edit', async (e) =>
        (
          await e.decide({
            kind: 'edit_cell',
            datasetId: plumesId,
            rowId: 2,
            columnId: 'c3',
            value: { text: '180' },
            reason: 'The wind log says south',
          })
        ).map(content),
      );
      await both('edited', reconcile);
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 120_000);

  it('records, refuses, reverts, exports and reopens project conventions as the TypeScript engine does', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const lng = {
      standardConditions: 'std-15C-101.325kPa',
      energyUnit: 'MMBtu',
      combustionTemperature: 15,
      meteringTemperature: 15.55,
      tonneToEnergy: { factor: 51.9, unit: 'MMBtu/t', source: '  Sales contract, clause 12.3 ' },
    };
    const set = (conventions: unknown, reason = 'Per the sales contract') =>
      ({ kind: 'set_conventions', conventions, reason }) as Decision;
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Conventions', profile: { ...PROFILE } });
      await both('no conventions', async (e) => (await e.getProject()).conventions);
      const file = { kind: 'path' as const, path: fixturePath('csv_well_daily_golden.csv') };
      const [ds] = await both('import', async (e) => e.awaitJob<DatasetSummary>(await e.importFile(file)));
      const [first] = await both('set', async (e) => (await e.decide(set({ ...lng, energyUnit: 'GJ' }))).map(content));
      for (const bad of [
        { ...lng, standardConditions: 'std-25C-101.325kPa' },
        { ...lng, energyUnit: 'therm' },
        { ...lng, combustionTemperature: 16 },
        { ...lng, meteringTemperature: 25 },
        { ...lng, tonneToEnergy: { factor: -1, unit: 'MMBtu/t', source: 'x' } },
        { ...lng, tonneToEnergy: { factor: 52, unit: 'MMBtu/kg', source: 'x' } },
        { ...lng, tonneToEnergy: { factor: 52, unit: 'MMBtu/t', source: ' ' } },
        { ...lng, tonneToEnergy: { factor: 52, unit: 'MMBtu/t' } },
        { ...lng, extra: true },
        { energyUnit: 'GJ' },
        'MMBtu',
        null,
      ]) {
        await both(`refuses ${JSON.stringify(bad)}`, (e) => e.decide(set(bad)));
      }
      await both('unchanged', (e) => e.decide(set({ ...lng, energyUnit: 'GJ' })));
      await both('no reason', (e) => e.decide(set(lng, ' ')));
      const [second] = await both('changed', async (e) => (await e.decide(set(lng, 'Signed'))).map(content));
      await both('revert', async (e) =>
        (await e.decide({ kind: 'revert', seq: second?.[0]?.seq ?? 0, reason: 'Not signed' })).map(content),
      );
      await both('reverted', async (e) => (await e.getProject()).conventions);
      await both('set again', async (e) => (await e.decide(set(lng, 'Signed now'))).map(content));
      const [x, y] = await both('export', async (e) => {
        const r = await e.awaitJob<ExportResult>(await e.exportData({ datasetId: ds.id, profile: 'csv' }));
        const readme = readZip(r.bytes as Uint8Array).readText('README.txt');
        // The export ID and time differ between the engines' clocks; the conventions line does not.
        return {
          conventions: r.manifest.conventions,
          readme: readme.split('\n').filter((l) => l.startsWith('CONVENTIONS')),
        };
      });
      expect(x.readme).toEqual([
        'CONVENTIONS: standard conditions 15 °C and 101.325 kPa, energy in MMBtu, combustion at 15 °C, metering at 15.55 °C (60 °F), 51.9 MMBtu/t (Sales contract, clause 12.3)',
      ]);
      expect(y.conventions).toMatchObject({ tonneToEnergy: { source: 'Sales contract, clause 12.3' } });
      expect(first?.[0]?.action).toBe('project.conventions');
      // Both engines open the native engine's project file to the same conventions.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      const bytes = saved.bytes as Uint8Array;
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const { opened } = await openNatively(bytes);
      try {
        await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
        );
        expect((await opened.client.getProject()).conventions).toEqual((await opener.getProject()).conventions);
        expect((await opener.getProject()).conventions).toEqual((await lite.getProject()).conventions);
      } finally {
        stopNative(opened);
        opener.close();
      }
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 120_000);

  it('compares datasets, stages and periods as the TypeScript engine does', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const compare = (req: unknown) => async (e: EngineClient) =>
      e.awaitJob<Comparison>(await e.compareDatasets(req as CompareRequest));
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Compare', profile: { ...PROFILE } });
      const golden = { kind: 'path' as const, path: fixturePath('csv_well_daily_golden.csv') };
      const [a] = await both('first import', async (e) => e.awaitJob<DatasetSummary>(await e.importFile(golden)));
      const [b] = await both('second import', async (e) => e.awaitJob<DatasetSummary>(await e.importFile(golden)));
      const schema = await lite.getSchema(b.id);
      const col = (name: string) => schema.columns.find((c) => c.name === name)?.id ?? '';
      await both('an edit', async (e) =>
        (
          await e.decide({
            kind: 'edit_cell',
            datasetId: b.id,
            rowId: 0,
            columnId: col('Pressure'),
            value: { text: '1860.5' },
            reason: 'Gauge "re-read" on site',
          })
        ).map(content),
      );
      const working = (id: string) => ({ datasetId: id, stage: 'working' });
      const [byPosition] = await both('by position', compare({ left: working(a.id), right: working(b.id), key: [] }));
      expect(byPosition.changedCells).toBe(1);
      await both(
        'refuses a key that repeats',
        compare({ left: working(a.id), right: working(b.id), key: ['well_id', 'date'] }),
      );
      await both(
        'totals per well',
        compare({ left: working(a.id), right: working(b.id), key: ['well_id'], totals: true }),
      );
      await both('totals of each side', compare({ left: working(a.id), right: working(b.id), key: [], totals: true }));

      // One dataset: its working stage against its output, after a filter and a selection.
      // A step's result carries its entry, whose time is each engine's clock's; its description and
      // the description's template are not.
      await both('a filter', async (e) => {
        const r = await e.awaitJob<StepResult>(
          await e.applyStep(
            a.id,
            { kind: 'filter', predicate: { column: col('well_id'), op: 'eq', value: 'NS-A01' } },
            'One well',
          ),
        );
        return [r.description, r.descriptionText];
      });
      const keep = schema.columns.filter((c) => c.name !== 'Water cut').map((c) => c.id);
      await both('a selection', async (e) => {
        const r = await e.awaitJob<StepResult>(
          await e.applyStep(a.id, { kind: 'select_columns', columnIds: keep }, 'No water cut'),
        );
        return [r.description, r.descriptionText];
      });
      const [stages] = await both(
        'working against output',
        compare({ left: working(a.id), right: { datasetId: a.id, stage: 'output' }, key: [] }),
      );
      expect(stages.differences[0]?.why).toEqual(['Left out of the output by its filters.']);
      const december = { from: '2025-12-01T00:00:00.000Z', to: '2026-01-01T00:00:00.000Z' };
      const january = { from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' };
      await both(
        'two months per well',
        compare({
          left: { ...working(b.id), period: december },
          right: { ...working(b.id), period: january },
          key: ['well_id'],
          totals: true,
        }),
      );
      await both(
        'two months as rows',
        compare({
          left: { ...working(b.id), period: december },
          right: { ...working(b.id), period: january },
          key: [],
        }),
      );
      await both(
        'output by key against another dataset',
        compare({ left: { datasetId: a.id, stage: 'output' }, right: working(b.id), key: [], totals: false }),
      );
      for (const [what, req] of [
        ['a key that is no list', { left: working(a.id), right: working(b.id), key: 'well_id' }],
        ['a key named twice', { left: working(a.id), right: working(b.id), key: ['well_id', 'well_id'] }],
        ['totals that are no boolean', { left: working(a.id), right: working(b.id), key: [], totals: 1 }],
        ['an unknown dataset', { left: working('d9'), right: working(b.id), key: [] }],
        ['a missing dataset', { left: { stage: 'working' }, right: working(b.id), key: [] }],
        ['an unknown stage', { left: { datasetId: a.id, stage: 'raw' }, right: working(b.id), key: [] }],
        [
          'a period of dates',
          {
            left: working(a.id),
            right: { ...working(b.id), period: { from: '2026-01-01', to: '2026-02-01' } },
            key: [],
          },
        ],
        [
          'a period of an impossible day',
          {
            left: { ...working(a.id), period: { from: '2026-02-29T00:00:00.000Z', to: january.to } },
            right: working(b.id),
            key: [],
          },
        ],
        [
          'a period that ends first',
          { left: working(a.id), right: { ...working(b.id), period: { from: january.to, to: january.from } }, key: [] },
        ],
        ['a key column on neither side', { left: working(a.id), right: working(b.id), key: ['Choke'] }],
        [
          'a key column only on the left',
          { left: working(b.id), right: { datasetId: a.id, stage: 'output' }, key: ['Water cut'] },
        ],
        ['no request', null],
      ] as const) {
        await both(`refuses ${what}`, compare(req));
      }
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 120_000);

  it('compares values within a tolerance as the TypeScript engine does', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<T> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return y as T;
    };
    const compare = (req: unknown) => async (e: EngineClient) =>
      e.awaitJob<Comparison>(await e.compareDatasets(req as CompareRequest));
    const text = (name: string, lines: string[]) => async (e: EngineClient) =>
      e.awaitJob<DatasetSummary>(
        await e.importFile({ kind: 'bytes', bytes: new TextEncoder().encode(`${lines.join('\n')}\n`), name }),
      );
    const fixture = (name: FixtureName) => async (e: EngineClient) =>
      e.awaitJob<DatasetSummary>(await e.importFile({ kind: 'path', path: fixturePath(name) }));
    const columnOf = async (ds: DatasetSummary, name: string) =>
      (await lite.getSchema(ds.id)).columns.find((c) => c.name === name)?.id ?? '';
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Tolerance', profile: { ...PROFILE } });

      // A historian's flow as volumes per gas day against the volumes accounting reported.
      const historian = await both('historian', fixture('csv_historian_gas_meters.csv'));
      const accounting = await both('accounting', fixture('csv_accounting_gas_days.csv'));
      const flow = await columnOf(historian, 'Flow');
      await both('gas days', async (e) => {
        const r = await e.awaitJob<StepResult>(
          await e.applyStep(
            historian.id,
            {
              kind: 'resample',
              time: await columnOf(historian, 'Timestamp'),
              interval: 'day',
              zone: 'Europe/London',
              dayStart: 5,
              by: [await columnOf(historian, 'Meter')],
              aggregations: [
                { column: flow, method: 'time_total' },
                { column: flow, method: 'time_covered' },
                { column: flow, method: 'time_mean' },
              ],
              interpolation: 'step',
              gaps: 'mark',
            },
            'Volumes per gas day',
          ),
        );
        return [r.description, r.outputRows];
      });
      const [made, reported] = [
        { datasetId: historian.id, stage: 'output' },
        { datasetId: accounting.id, stage: 'working' },
      ];
      const day = { left: 'Period', right: 'Gas day' };
      const volume = { left: 'Flow (total over time)', right: 'Volume', tolerance: { percent: 1 } };
      const days = await both(
        'volumes per gas day',
        compare({ left: made, right: reported, key: ['Meter', day], values: [volume] }),
      );
      expect(days.values[0]?.all).toMatchObject({ compared: 15, agree: 11, partial: 3 });
      expect(days.differences.some((d) => d.why.length > 0)).toBe(true);
      await both(
        'the other way round',
        compare({
          left: reported,
          right: made,
          key: [{ left: 'Gas day', right: 'Period' }, 'Meter'],
          values: [{ left: 'Volume', right: 'Flow (total over time)', tolerance: { percent: 1, amount: 0.02 } }],
        }),
      );
      const period = { from: '2026-03-26T00:00:00.000Z', to: '2026-04-02T00:00:00.000Z' };
      for (const key of [['Meter'], [day], [], ['Meter', day]]) {
        await both(
          `totals per ${JSON.stringify(key)}`,
          compare({
            left: { ...made, period },
            right: { ...reported, period },
            key,
            totals: true,
            values: [{ ...volume, tolerance: { amount: 20, percent: 2 } }],
          }),
        );
      }
      await both('by position', compare({ left: made, right: reported, key: [], values: [volume] }));
      await both('output against itself, every column', compare({ left: made, right: made, key: ['Meter', 'Period'] }));
      await both('every column, by names of their own', compare({ left: made, right: reported, key: ['Meter', day] }));
      await both(
        'totals of every column, by names of their own',
        compare({ left: made, right: reported, key: [day], totals: true }),
      );
      // The days covered in part are counted, also when both sides are the same output and agree.
      await both('hours with a value against a day of them', (e) =>
        compare({
          left: made,
          right: made,
          key: ['Meter', 'Period'],
          values: [
            { left: 'Flow (hours with a value)', right: 'Flow (hours with a value)', tolerance: { amount: 0 } },
            { left: 'Flow (time-weighted mean)', right: 'Flow (time-weighted mean)', tolerance: { percent: 0 } },
          ],
        })(e),
      );

      // Days named by their end, dates against times, numbers as a key, means, and values left empty.
      const dated = (n: number) => `2026-05-${String(n).padStart(2, '0')}`;
      const volumes = [10, 12, 9, 14, 11, 13];
      const starts = await both(
        'days by their start',
        text('starts.csv', [
          'Day,Run,Volume (Mscf),Pressure (barg),Depth (m),Tag',
          ...volumes.map((v, i) => `${dated(i + 1)},${10 - i},${v},${50 + i},${1000 + i},${i % 2 === 0 ? '' : 'x'}`),
        ]),
      );
      const ends = await both(
        'days by their end',
        text('ends.csv', [
          'Gas day,Run,Reported (Mscf),Pressure (barg),Depth (ft),Tag',
          ...volumes.map((v, i) => `${dated(i + 2)},${10 - i},${v},${50 + i},${3280 + 3 * i},${i === 3 ? '' : 'x'}`),
        ]),
      );
      const stamped = await both(
        'times',
        text('stamped.csv', [
          'Stamp,Volume (Mscf),Flow (Mscf/d),Note',
          ...volumes.map((v, i) => `${dated(i + 1)}T00:00:00Z,${i === 2 ? '' : v + 1},${v},n${i}`),
        ]),
      );
      const [left, right] = [
        { datasetId: starts.id, stage: 'working' },
        { datasetId: ends.id, stage: 'working' },
      ];
      const byDay = { left, right, key: [{ left: 'Day', right: 'Gas day' }] };
      const exact = { left: 'Volume', right: 'Reported', tolerance: { amount: 0 } };
      const later = await both('days later', compare({ ...byDay, values: [exact] }));
      expect(later.values[0]?.dayShift).toEqual({ days: 1, compared: 6, agree: 6 });
      const earlier = await both(
        'days earlier',
        compare({
          left: right,
          right: left,
          key: [{ left: 'Gas day', right: 'Day' }],
          values: [{ left: 'Reported', right: 'Volume', tolerance: { amount: 0 } }],
        }),
      );
      expect(earlier.values[0]?.dayShift).toEqual({ days: -1, compared: 6, agree: 6 });
      await both(
        'three pairs, one converted, by a number, a day and an empty text',
        compare({
          left,
          right,
          key: ['Run', 'Tag'],
          values: [
            exact,
            { left: 'Pressure', right: 'Pressure', tolerance: { amount: 1, percent: 0.25 } },
            { left: 'Depth', right: 'Depth', tolerance: { percent: 0.05 } },
          ],
        }),
      );
      const times = { datasetId: stamped.id, stage: 'working' };
      const instants = await both(
        'dates against times',
        compare({
          left,
          right: times,
          key: [{ left: 'Day', right: 'Stamp' }],
          values: [{ left: 'Volume', right: 'Volume', tolerance: { amount: 0, percent: 8 } }],
        }),
      );
      expect(instants.matched).toBe(6);
      await both('times against dates', compare({ left: times, right: left, key: [{ left: 'Stamp', right: 'Day' }] }));

      // Two columns of one dataset as the same rows, one edited; and its output, which a filter shortens.
      const meters = await both(
        'meters',
        text('meters.csv', [
          'Batch,Metered (m3),Allocated (bbl),Zero (bbl),Plain',
          'A,100,629,0,1',
          'B,200,1258.5,0,2',
          'C,,630,0,3',
          'D,,,0,',
          'E,300,,0,5',
        ]),
      );
      const allocated = await columnOf(meters, 'Allocated');
      await both('an edit', async (e) =>
        (
          await e.decide({
            kind: 'edit_cell',
            datasetId: meters.id,
            rowId: 1,
            columnId: allocated,
            value: { text: '1200' },
            reason: 'Ticket "7731"',
          })
        ).map(content),
      );
      const own = { datasetId: meters.id, stage: 'working' };
      const halves = [
        { left: 'Metered', right: 'Allocated', tolerance: { percent: 0.5 } },
        { left: 'Metered', right: 'Zero', tolerance: { percent: 0.5, amount: 0 } },
        { left: 'Plain', right: 'Plain', tolerance: { amount: 0.1 } },
      ];
      const pairs = await both(
        'two columns of one dataset',
        compare({ left: own, right: own, key: [], values: halves }),
      );
      expect(pairs).toMatchObject({ matchedBy: 'row', groups: [] });
      expect(pairs.differences.flatMap((d) => d.why)).toEqual([
        expect.stringMatching(/^Edited on the right in entry \d+ by Prasad: "Ticket \\"7731\\""\.$/),
      ]);
      await both('a filter', async (e) => {
        const predicate = { column: allocated, op: 'gt' as const, value: 629.5 };
        const r = await e.awaitJob<StepResult>(await e.applyStep(meters.id, { kind: 'filter', predicate }, 'Large'));
        return r.description;
      });
      const output = { ...own, stage: 'output' };
      await both('rows a filter left out', compare({ left: own, right: output, key: [], values: halves }));
      await both('and the other way round', compare({ left: output, right: own, key: [], values: halves }));

      // More differences than are listed, and more groups; the figures are of all of them.
      const many = await both(
        'many rows',
        text('many.csv', [
          'Sample,Name,Value (m3),Other (m3)',
          ...Array.from({ length: 1_300 }, (_, i) => `${(i * 7) % 1_300},s${i},${i / 7},${i / 7 + (i % 3) / 10}`),
        ]),
      );
      const long = { datasetId: many.id, stage: 'working' };
      for (const key of [['Sample', 'Name'], ['Name'], ['Sample']]) {
        const r = await both(
          `many rows by ${key.join(' and ')}`,
          compare({
            left: long,
            right: long,
            key,
            values: [
              { left: 'Value', right: 'Other', tolerance: { amount: 0.1 } },
              { left: 'Other', right: 'Value', tolerance: { amount: 0.01, percent: 0.01 } },
            ],
          }),
        );
        expect(r.truncated).toBe(true);
        expect(r.groups[0]).toMatchObject({ count: 1_300 });
        expect(r.groups[0]?.groups).toHaveLength(1_000);
      }

      const good = { ...byDay, values: [exact] };
      const pair = (o: object) => ({ ...good, values: [{ ...exact, ...o }] });
      for (const [what, req] of [
        ['values that are no list', { ...good, values: 'Volume' }],
        ['values that are null', { ...good, values: null }],
        ['no values', { ...good, values: [] }],
        ['a value that is null', { ...good, values: [null] }],
        ['a value that is a name', { ...good, values: ['Volume'] }],
        ['a value without a right column', { ...good, values: [{ left: 'Volume', tolerance: { amount: 1 } }] }],
        ['a value whose name is a number', pair({ left: 5 })],
        ['a value compared twice', { ...good, values: [exact, { ...exact, tolerance: { percent: 5 } }] }],
        ['one column twice under one name', { ...good, values: [exact, exact] }],
        ['no tolerance', pair({ tolerance: undefined })],
        ['a tolerance that is null', pair({ tolerance: null })],
        ['a tolerance that is a number', pair({ tolerance: 5 })],
        ['an empty tolerance', pair({ tolerance: {} })],
        ['an amount below zero', pair({ tolerance: { amount: -1 } })],
        ['an amount that is text', pair({ tolerance: { amount: '1' } })],
        ['an amount that is null', pair({ tolerance: { amount: null, percent: 1 } })],
        ['a percentage that is true', pair({ tolerance: { percent: true } })],
        ['a column that is not on the left', pair({ left: 'Reported' })],
        ['a column that is not on the right', pair({ right: 'Volume' })],
        ['a date on the left', pair({ left: 'Day' })],
        ['a text on the right', pair({ right: 'Tag' })],
        ['other units', pair({ right: 'Pressure' })],
        ['a unit on the left only', pair({ right: 'Run' })],
        ['a unit on the right only', pair({ left: 'Run' })],
        [
          'pressures as totals',
          { ...good, totals: true, values: [{ left: 'Pressure', right: 'Pressure', tolerance: { amount: 1 } }] },
        ],
        [
          'a rate against an amount',
          { left: times, right: left, key: [], values: [{ left: 'Flow', right: 'Volume', tolerance: { amount: 1 } }] },
        ],
        [
          'an amount against a rate',
          { left, right: times, key: [], values: [{ left: 'Volume', right: 'Flow', tolerance: { amount: 1 } }] },
        ],
        [
          'rates as totals',
          {
            left: times,
            right: times,
            key: [],
            totals: true,
            values: [{ left: 'Flow', right: 'Flow', tolerance: { amount: 1 } }],
          },
        ],
        ['a key that repeats', { ...good, key: ['Tag'] }],
        ['a key pair without a right name', { ...good, key: [{ left: 'Day' }] }],
        ['a key pair that is null', { ...good, key: [null] }],
        ['a left key column twice', { ...good, key: ['Run', { left: 'Run', right: 'Tag' }] }],
        ['a right key column twice', { ...good, key: ['Run', { left: 'Tag', right: 'Run' }] }],
        ['a key column of another kind', { ...good, key: [{ left: 'Day', right: 'Run' }] }],
        ['a key column that is not on the right', { ...good, key: ['Day'] }],
        ['a key column that is not on the left', { ...good, key: [{ left: 'Gas day', right: 'Gas day' }] }],
      ] as const) {
        const r = await both(`refuses ${what}`, compare(req));
        expect(r, what).toMatchObject({ code: expect.any(String), fix: expect.any(String) });
      }
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 120_000);

  /** Two engines side by side: every answer alike, in the order of its members too. */
  const sideBySide = async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<T> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      const found = new Map<string, string>();
      orderDifferences(x, y, what, found);
      expect([...found]).toEqual([]);
      return y as T;
    };
    const trying = (what: string, datasetId: string, step: StepInput) =>
      both(what, async (e) => {
        const r = await e.awaitJob<StepResult>(await e.applyStep(datasetId, step, 'For the report'));
        return [r.description, r.outputRows] as const;
      });
    /** A package from both engines, whose `same` compares them, or the refusal both gave. */
    const packaging = async (what: string, request: ExportRequest, same: typeof sameReport): Promise<ExportResult> => {
      const [a, b] = (await Promise.all(
        [nat.client, lite].map((e) => settled(async () => e.awaitJob<ExportResult>(await e.exportData(request)))),
      )) as [ExportResult, ExportResult];
      if (a.validation === undefined || b.validation === undefined) expect(a, what).toEqual(b);
      else same(a, b, what);
      return b;
    };
    return {
      nat: nat.client,
      lite,
      both,
      importing: (what: string, name: string, text: string) =>
        both(what, async (e) =>
          e.awaitJob<DatasetSummary>(
            await e.importFile({ kind: 'bytes', bytes: new TextEncoder().encode(text), name }),
          ),
        ),
      /** The IDs of a dataset's columns by name, those its steps made too. */
      columns: async (datasetId: string) => {
        const { columns } = await lite.getSchema(datasetId, 'output');
        return (name: string) => columns.find((c) => c.name === name)?.id ?? `no column ${name}`;
      },
      /** A step that was drawn, which the data may not allow: both take it, or both refuse it alike. */
      trying,
      /** A step that is taken. A refusal that both give alike would leave what follows untested. */
      step: async (what: string, datasetId: string, step: StepInput) => {
        const said = await trying(what, datasetId, step);
        expect(said, what).toEqual([expect.any(String), expect.any(Number)]);
        return said;
      },
      decide: (what: string, decision: Decision) => both(what, async (e) => (await e.decide(decision)).map(content)),
      report: (what: string, datasetId: string, settings: unknown) =>
        both(what, async (e) =>
          e.awaitJob<ProductionReport>(await e.productionReport({ datasetId, settings: settings as ReportSettings })),
        ),
      exporting: (what: string, datasetId: string, settings: unknown) =>
        packaging(what, { datasetId, profile: 'production-report', report: settings as ReportSettings }, sameReport),
      statements: (what: string, datasetId: string, settings: unknown) =>
        both(what, async (e) =>
          e.awaitJob<EmissionStatements>(
            await e.emissionStatements({ datasetId, settings: settings as StatementSettings }),
          ),
        ),
      stating: (what: string, datasetId: string, settings: unknown, more: Partial<ExportRequest> = {}) =>
        packaging(
          what,
          { datasetId, profile: 'emissions-statement', statement: settings as StatementSettings, ...more },
          sameStatements,
        ),
      /** The log's entries, without the times each engine's own clock gave and what is made with them. */
      log: () =>
        both('the log', async (e) =>
          (await e.listAudit({ offset: 0, limit: 500 })).items.map(content).map((entry) => {
            const { record } = (entry.payload ?? {}) as { record?: ExportRecord };
            if (record === undefined) return entry;
            const { createdAt: _at, packageSha256: _hash, ...rest } = record;
            return { ...entry, payload: rest };
          }),
        ),
      close: () => {
        stopNative(nat);
        lite.close();
      },
    };
  };

  it('makes daily and monthly reports as the TypeScript engine does: figures, notes, workbooks and refusals', async () => {
    const { nat, lite, both, importing, columns, step, decide, report, exporting, log, close } = await sideBySide();
    const fixture = (name: FixtureName) =>
      both(name, async (e) =>
        e.awaitJob<DatasetSummary>(await e.importFile({ kind: 'path', path: fixturePath(name) })),
      );
    const edit = (datasetId: string, rowId: number, columnId: string, text: string) =>
      decide(`edit row ${rowId}`, {
        kind: 'edit_cell',
        datasetId,
        rowId,
        columnId,
        value: { text },
        reason: 'As metered',
      });
    const all = (names: string[], id: (name: string) => string, as: string) =>
      names.map((n) => ({ column: id(n), as }));
    try {
      for (const e of [nat, lite]) await e.newProject({ name: 'Reports', profile: { ...PROFILE } });

      // A month of daily reports, one row repeated until it is left out, and some values edited.
      const month = await fixture('xlsx_daily_reports_month.xlsx');
      const well = await columns(month.id);
      const daily = {
        period: 'day',
        of: null,
        date: well('Report date'),
        series: [well('Well')],
        values: [...all(['Hours on', 'Oil', 'Gas', 'Water'], well, 'total'), { column: well('THP'), as: 'mean' }],
      };
      expect(await report('a repeated row', month.id, daily)).toMatchObject({ code: 'INVALID_INPUT' });
      expect(await exporting('a repeated row, exported', month.id, daily)).toMatchObject({ code: 'INVALID_INPUT' });
      await report('the day before it', month.id, { ...daily, of: '2026-12-04' });
      await decide('leave the row out', {
        kind: 'exclude_rows',
        datasetId: month.id,
        rows: [27],
        reason: 'The same row twice',
      });
      expect(await report('the last day', month.id, daily)).toMatchObject({ rows: 30, seriesCount: 6, noteCount: 1 });
      await exporting('the last day, exported', month.id, daily);
      await edit(month.id, 19, well('Oil'), '850');
      await edit(month.id, 25, well('Gas'), '1400.25');
      await edit(month.id, 25, well('Gas'), '1430.125');
      await edit(month.id, 20, well('Well'), 'A-07');
      for (const [what, settings] of [
        ['the month so far', { ...daily, period: 'month' }],
        ['a day of it', { ...daily, of: '2026-12-03' }],
        ['the first day', { ...daily, of: '2026-12-01' }],
        ['by status', { ...daily, period: 'month', of: '2026-12', series: [well('Status'), well('Well')] }],
        ['the last values', { ...daily, period: 'month', values: all(['Oil', 'THP'], well, 'last') }],
        ['means', { ...daily, values: all(['Hours on', 'Oil', 'THP'], well, 'mean') }],
      ] as const) {
        const r = await report(what, month.id, settings);
        expect(r.lines?.length, what).toBeGreaterThan(5);
        expect((await exporting(`${what}, exported`, month.id, settings)).ok, what).toBe(true);
      }
      await both('the status as a value', async (e) =>
        e.awaitJob(
          await e.productionReport({
            datasetId: month.id,
            settings: { ...daily, values: [{ column: well('Status'), as: 'last' }] } as ReportSettings,
          }),
        ),
      );

      // Gas days made from a historian's readings, one of them changed and one left out.
      const historian = await fixture('csv_historian_gas_meters.csv');
      const reading = await columns(historian.id);
      await edit(historian.id, 5, reading('Flow'), '59.90');
      await decide('leave a reading out', {
        kind: 'exclude_rows',
        datasetId: historian.id,
        rows: [40],
        reason: 'A spike',
      });
      const readings = {
        period: 'day',
        of: null,
        date: reading('Timestamp'),
        series: [reading('Meter')],
        values: all(['Flow'], reading, 'total'),
      };
      expect(await report('readings', historian.id, readings)).toMatchObject({ code: 'INVALID_INPUT' });
      const resample = (interval: 'day' | 'month'): StepInput => ({
        kind: 'resample',
        time: reading('Timestamp'),
        interval,
        by: [reading('Meter')],
        ...(interval === 'day' ? { zone: 'America/Chicago', dayStart: 9 } : {}),
        interpolation: 'step',
        gaps: 'mark',
        aggregations: (['time_mean', 'time_total', 'time_covered', 'last'] as const).map((method) => ({
          column: reading('Flow'),
          method,
        })),
      });
      await step('by the month', historian.id, resample('month'));
      const gas = await columns(historian.id);
      const gasDays = {
        ...readings,
        date: gas('Period'),
        values: [
          ...all(['Flow (time-weighted mean)', 'Flow (total over time)', 'Flow (hours with a value)'], gas, 'total'),
          ...all(['Flow (last)'], gas, 'last'),
        ],
      };
      expect(await report('months', historian.id, gasDays)).toMatchObject({ code: 'INVALID_INPUT' });
      await both('without the step', (e) => e.removeStep(historian.id, 's1', 'By the day instead').then(content));
      await step('by the day', historian.id, resample('day'));
      for (const [period, of] of [
        ['day', null],
        ['day', '2026-03-31'],
        ['month', '2026-03'],
        ['month', null],
      ] as const) {
        const what = `gas days, ${period} ${of ?? 'last'}`;
        const r = await report(what, historian.id, { ...gasDays, period, of });
        if (of === '2026-03') expect(r.notes.map((n) => n.kind)).toContain('changed');
        expect((await exporting(`${what}, exported`, historian.id, { ...gasDays, period, of })).ok, what).toBe(true);
      }

      // Rates, stocks and means over the turn of a month, a filter, and every request refused.
      const tanks = await importing('tanks', 'tanks.csv', `${TANKS.join('\n')}\n`);
      const tank = await columns(tanks.id);
      const stocks = {
        period: 'day',
        of: null,
        date: tank('date'),
        series: [tank('tank')],
        values: [
          ...all(['stock', 'counter'], tank, 'last'),
          ...all(['temp'], tank, 'mean'),
          ...all(['flow'], tank, 'total'),
        ],
      };
      for (const [period, of] of [
        ['day', null],
        ['day', '2026-03-01'],
        ['day', '2026-02-28'],
        ['month', '2026-02'],
        ['month', '2026-03'],
      ] as const) {
        const what = `tanks, ${period} ${of ?? 'last'}`;
        await report(what, tanks.id, { ...stocks, period, of });
        expect((await exporting(`${what}, exported`, tanks.id, { ...stocks, period, of })).ok, what).toBe(true);
      }
      for (const [what, settings] of [
        ...refusedOfTanks(tank),
        ['a date column there is not', { ...stocks, date: 'c99' }],
        ['a series column there is not', { ...stocks, series: ['c99'] }],
        ['a value there is not', { ...stocks, values: [{ column: 'c99', as: 'last' }] }],
        ['a number for the period', { ...stocks, period: 1 }],
        ['settings that are a list', [stocks]],
        ['settings that are null', null],
        ['a date that is no name', { ...stocks, date: 5 }],
        ['a series column that is no name', { ...stocks, series: [5] }],
        ['a basis of its own', { ...stocks, values: [{ column: tank('stock'), as: 'sum' }] }],
        ['a month that is a year', { ...stocks, period: 'month', of: '2026' }],
        ['a month there is not', { ...stocks, period: 'month', of: '2026-13' }],
      ] as [string, unknown][]) {
        expect(await report(`refuses ${what}`, tanks.id, settings), what).toMatchObject({
          code: expect.any(String),
          fix: expect.any(String),
        });
      }
      expect(await report('no dataset', 'd99', stocks)).toMatchObject({ code: 'NOT_FOUND' });
      await both('an export without settings', async (e) =>
        e.awaitJob(await e.exportData({ datasetId: tanks.id, profile: 'production-report' })),
      );
      await step('one tank', tanks.id, {
        kind: 'filter',
        predicate: { op: 'eq', column: tank('tank'), value: 'T1' },
      });
      const one = { ...stocks, series: [], values: all(['flow'], tank, 'mean') };
      expect(await report('one series', tanks.id, one)).toMatchObject({ seriesColumns: [], seriesCount: 1 });
      expect((await exporting('one series, exported', tanks.id, { ...one, period: 'month' })).ok).toBe(true);

      // More series and notes than an answer lists, which the workbook has all of; and too many.
      const wide = (series: number, days: number) =>
        [
          'day,name,volume (Mscf),pressure (psig)',
          ...Array.from({ length: series * days }, (_, i) => {
            const [n, d] = [i % series, Math.floor(i / series)];
            return (n + d) % 5 === 0 ? '' : `2026-05-0${d + 1},s${n},${n / 7},${(n * d) % 4 === 0 ? '' : 60 + d / 3}`;
          }).filter((line) => line !== ''),
          '',
        ].join('\n');
      const many = await importing('many series', 'many.csv', wide(900, 4));
      const named = await columns(many.id);
      const wells = {
        period: 'day',
        of: null,
        date: named('day'),
        series: [named('name')],
        values: [...all(['volume'], named, 'total'), ...all(['pressure'], named, 'mean')],
      };
      const shown = await report('many series', many.id, wells);
      expect(shown).toMatchObject({ seriesCount: 900, lines: { length: 500 }, notes: { length: 500 } });
      expect(shown.noteCount).toBeGreaterThan(900);
      const packed = await exporting('many series, exported', many.id, { ...wells, period: 'month' });
      const book = openWorkbook(readZip(packed.bytes as Uint8Array).read('monthly-report-2026-05.xlsx'));
      expect(book.readSheet('Month').rows).toHaveLength(901);
      const tooMany = await importing('too many series', 'crowd.csv', wide(12_600, 1));
      expect(await report('too many series', tooMany.id, wells)).toMatchObject({ code: 'INVALID_INPUT' });

      // Excel has no dates before 1900: the report is made, and its workbook is refused.
      const early = await importing('early', 'early.csv', 'day,well,oil (bbl)\n1899-12-30,A,1\n1899-12-31,A,2\n');
      const old = await columns(early.id);
      const oil = {
        period: 'day',
        of: null,
        date: old('day'),
        series: [old('well')],
        values: all(['oil'], old, 'total'),
      };
      expect(await report('early', early.id, oil)).toMatchObject({ all: [{ day: 2, change: 1, total: 3 }] });
      expect(await exporting('early, exported', early.id, oil)).toMatchObject({ code: expect.any(String) });

      // Every export is in the log of both engines; the reports on the screen are in neither.
      expect((await log()).filter((e) => e.action === 'export.create')).toHaveLength(18);
    } finally {
      close();
    }
  }, 120_000);

  it('makes the reports of generated datasets as the TypeScript engine does', async () => {
    const { nat, lite, importing, columns, trying, decide, report, exporting, close } = await sideBySide();
    const seen = new Map<string, number>();
    const count = (what: string) => seen.set(what, (seen.get(what) ?? 0) + 1);
    try {
      for (const e of [nat, lite]) await e.newProject({ name: 'Generated', profile: { ...PROFILE } });
      for (let seed = 1; seed <= 30; seed++) {
        const d = draws(seed);
        const drawn = drawnDays(d);
        const ds = await importing(`${seed}: import`, `generated-${seed}.csv`, drawn.text);
        const own = await columns(ds.id);
        const names = DRAWN_SERIES.map(own);
        const edit = (name: string, text: string) =>
          decide(`${seed}: edit ${name}`, {
            kind: 'edit_cell',
            datasetId: ds.id,
            rowId: d.below(ds.rowCount),
            columnId: own(name),
            value: { text },
            reason: 'As metered',
          });
        if (d.chance(0.4)) await edit(d.pick(['oil', 'rate', 'well', 'press']), '12.5');
        if (d.chance(0.3)) {
          const expression = { op: 'multiply' as const, left: { column: own('oil') }, right: { value: 2 } };
          await trying(`${seed}: calculate`, ds.id, { kind: 'calculate', name: 'twice', expression });
        }
        const timed = drawn.dated !== 'date';
        if (drawn.dated === 'clock') {
          const zone = d.pick(['UTC', 'Europe/London', 'America/Chicago']);
          await trying(`${seed}: zone`, ds.id, { kind: 'local_time', columnId: own('when'), zone, by: [] });
        }
        // The zone's step gives the instants in a column of its own.
        const when = (await columns(ds.id))('when');
        if (d.chance(0.2)) {
          await decide(`${seed}: exclude`, {
            kind: 'exclude_rows',
            datasetId: ds.id,
            rows: [d.below(ds.rowCount)],
            reason: 'Not needed',
          });
        }
        if (d.chance(0.2)) {
          await trying(`${seed}: filter`, ds.id, { kind: 'filter', predicate: { op: 'not_null', column: own('oil') } });
        }
        const by = names.filter(() => d.chance(0.6));
        if (d.chance(timed ? 0.7 : 0.3)) {
          const interval = d.pick(['day', 'day', 'day', 'day', 'month']);
          await trying(`${seed}: resample`, ds.id, {
            kind: 'resample',
            time: when,
            interval,
            ...(timed && interval === 'day' && d.chance(0.5) ? { zone: 'America/Chicago', dayStart: 9 } : {}),
            by,
            gaps: d.pick(['mark', 'omit']),
            ...(timed ? { interpolation: d.pick(['step', 'linear']) } : {}),
            aggregations: [
              { column: own('oil'), method: d.pick(['sum', 'mean', 'last']) },
              { column: own('rate'), method: d.pick(['mean', 'min', 'count']) },
              ...(timed ? [{ column: own('flow'), method: 'time_mean' as const }] : []),
              // The hours with a value are in the output or left for the report to work out.
              ...(timed && d.chance(0.5) ? [{ column: own('flow'), method: 'time_covered' as const }] : []),
              ...(timed ? [{ column: own('rate'), method: 'time_total' as const }] : []),
            ],
          });
        }
        if (d.chance(0.3)) await edit(d.pick(['oil', 'rate', 'flow', 'since', 'when']), d.pick(['3', '2025-06-01']));

        // A step may have been refused: a drawn column can hold a text, which no method adds up.
        const output = (await lite.getSchema(ds.id, 'output')).columns;
        const date = output.find((c) => c.name === 'Period');
        if (date !== undefined) count('resampled');
        if (output.some((c) => c.name.startsWith('twice'))) count('calculated');
        const series = date !== undefined || d.chance(0.2) ? by : names;
        const numbers = output.filter(
          (c) => ['number', 'integer'].includes(c.type.value) && !series.includes(c.id) && !names.includes(c.id),
        );
        for (let n = 0; n < 4; n++) {
          const period = d.pick(['day', 'month']);
          const day = new Date(drawn.start + d.below(drawn.days) * 86_400_000).toISOString().slice(0, 10);
          const settings = {
            period,
            of: d.chance(0.3) ? null : period === 'day' ? day : day.slice(0, 7),
            date: date?.id ?? when,
            series,
            values: numbers.filter(() => d.chance(0.7)).map((c) => ({ column: c.id, as: basisDrawn(d, c.unit.value) })),
          };
          const what = `${seed}: report ${n + 1}`;
          const r = await report(what, ds.id, settings);
          count(r.lines === undefined ? 'refused' : `a report of a ${period}`);
          for (const kind of new Set(r.notes?.map((x) => x.kind))) count(`notes: ${kind}`);
          if (n === 0) {
            const made = await exporting(`${what}, exported`, ds.id, settings);
            if (made.ok) count('exported');
          }
        }
      }
      // The drawing reaches every kind of case.
      const kinds = ['calculated', 'resampled', 'refused', 'exported', 'a report of a day', 'a report of a month'];
      const notes = ['no-row', 'no-rows', 'no-value', 'part', 'changed', 'held'].map((k) => `notes: ${k}`);
      expect([...kinds, ...notes].filter((k) => (seen.get(k) ?? 0) < 3)).toEqual([]);
    } finally {
      close();
    }
  }, 120_000);

  it('calculates gas properties as the TypeScript engine does: values, edits, checks, conventions, recipes, project files and refusals', async () => {
    const { nat, lite, both, importing, columns, decide, close } = await sideBySide();
    const load = (what: string, lines: readonly string[]) => importing(what, `${what}.csv`, `${lines.join('\n')}\n`);
    const preview = (what: string, datasetId: string, s: unknown) =>
      both(what, (e) => e.previewStep(datasetId, s as StepInput));
    const apply = (what: string, datasetId: string, s: unknown) =>
      both(what, async (e) => {
        const r = await e.awaitJob<StepResult>(await e.applyStep(datasetId, s as StepInput, 'For the energy ledger'));
        return { ...r, audit: content(r.audit) };
      });
    const rows = (what: string, datasetId: string, stage: 'working' | 'output' = 'working') =>
      both(what, (e) => e.getRows({ datasetId, stage, offset: 0, limit: 1000 }));
    const conventions = (combustionTemperature: number | null, meteringTemperature: number | null) => ({
      ...NO_CONVENTIONS,
      combustionTemperature,
      meteringTemperature,
    });
    const set = (combustion: number | null, metering: number | null): Decision => ({
      kind: 'set_conventions',
      conventions: conventions(combustion, metering),
      reason: 'Sales contract, clause 4',
    });
    try {
      for (const e of [nat, lite]) await e.newProject({ name: 'Gas quality', profile: { ...PROFILE } });
      await both('the components', (e) => e.listGasComponents());
      const ds = await load('analyses', GAS_LOG);
      const [header, , pipeline, , , , , , condensate] = GAS_LOG as string[];
      const next = await load('next', [header ?? '', pipeline ?? '', condensate ?? '']);
      const schema = await lite.getSchema(ds.id);
      const id = await columns(ds.id);
      // Every pair of the standard's reference temperatures, then one of them applied.
      for (const metering of [0, 15, 15.55, 20]) {
        for (const combustion of [0, 15, 15.55, 20, 25]) {
          await preview(`${combustion}/${metering} °C`, ds.id, gasLogStep(schema, combustion, metering));
        }
      }
      const step = gasLogStep(schema);
      const applied = await apply('15/15 °C applied', ds.id, step);
      expect(applied.gas).toMatchObject({ calculated: 5, empty: 1, negative: 1, outside: 1, compressed: 1 });
      const cold = { ...gasLogStep(schema, 25, 0), columns: [{ property: 'gross_volume', name: ' GCV 25/0 ' }] };
      const second = await apply('25/0 °C applied', ds.id, cold);
      for (const stage of ['working', 'output'] as const) {
        await both(`${stage} schema`, (e) => e.getSchema(ds.id, stage));
        await rows(`${stage} rows`, ds.id, stage);
      }
      await both('the log', async (e) => (await e.listAudit({ action: ['step.apply'] })).items.map(content));
      const gcv = `${id('Methane')}~gas_GCV`;
      await both('statistics', (e) => e.getColumnStats(ds.id, gcv));
      await both('lineage', async (e) => {
        const l = await e.explainCell(ds.id, 1, gcv);
        return { ...l, history: l.history.map(({ at: _at, ...h }) => h) };
      });
      await both('checks', async (e) => (await e.awaitJob<CheckSummary>(await e.runChecks(ds.id))).issues);

      // Edited and excluded rows are read as they then stand; later steps read the new columns.
      const edit = (rowId: number, name: string, text: string): Decision => ({
        kind: 'edit_cell',
        datasetId: ds.id,
        rowId,
        columnId: id(name),
        value: { text },
        reason: 'Peak integrated by hand',
      });
      await decide('an edit', edit(6, 'Ethane', '2.5'));
      await decide('an edit that empties a cell', edit(0, 'Nitrogen', ''));
      await rows('rows after the edits', ds.id);
      await decide('an exclusion', { kind: 'exclude_rows', datasetId: ds.id, rows: [4, 5], reason: 'Baseline drift' });
      await rows('rows after the exclusion', ds.id);
      const { columns: _columns, ...others } = step;
      const again = { ...others, columns: [{ property: 'net_volume', name: 'Again' }] };
      await preview('previewed with rows excluded', ds.id, again);
      const energy = {
        kind: 'calculate',
        name: 'Energy',
        expression: { op: 'multiply', left: { column: id('Volume') }, right: { column: gcv } },
      };
      await apply('a calculation on them', ds.id, energy);
      await apply('a conversion of them', ds.id, {
        kind: 'convert_unit',
        columnId: gcv,
        toUnit: 'kWh/Sm3',
        mode: 'add_column',
      });
      await apply('a filter on them', ds.id, {
        kind: 'filter',
        predicate: { column: `${id('Methane')}~gas_Z`, op: 'not_null' },
      });
      await rows('the rows left', ds.id, 'output');
      await both('refuses to remove the step', (e) => e.removeStep(ds.id, applied.step.id, 'Not needed'));
      await both('an export', async (e) => {
        const r = await e.awaitJob<ExportResult>(await e.exportData({ datasetId: ds.id, profile: 'csv' }));
        return { csv: readZip(r.bytes as Uint8Array).readText('data.csv'), dataset: r.manifest.dataset };
      });

      // Conventions that a step contradicts are refused, and steps that contradict them.
      expect(await both('25/0 against 15/15', (e) => e.decide(set(15, 15)))).toMatchObject({
        message: expect.stringContaining('with combustion at 25 °C') as string,
      });
      await both('the later step goes', async (e) => content(await e.removeStep(ds.id, second.step.id, 'One pair')));
      const [first] = await decide('conventions as the step', set(15, 15));
      await both('25 °C against 15 °C', (e) => e.decide(set(25, 15)));
      await both('0 °C against 15 °C', (e) => e.decide(set(15, 0)));
      await preview('previews no other combustion', ds.id, cold);
      await both('applies no other combustion', async (e) =>
        e.awaitJob(await e.applyStep(ds.id, cold as StepInput, 'Not allowed')),
      );
      await preview('previews no other metering', ds.id, { ...cold, combustionTemperature: 15 });
      await decide('conventions that leave combustion open', set(null, 15));
      const contract = (name: string, combustion: number | null, metering: number | null): Decision => ({
        kind: 'set_contract',
        name,
        conventions: conventions(combustion, metering),
        reason: 'Signed 2026-03-01',
      });
      const under = (name: string | null): Decision => ({
        kind: 'assign_contract',
        datasetId: ds.id,
        contract: name,
        reason: 'Deliveries under this contract',
      });
      await decide('a contract at 15/15', contract('SPA', 15, 15));
      await decide('a contract at 25/0', contract('Pipeline', 25, 0));
      await both('refuses the other contract', (e) => e.decide(under('Pipeline')));
      const [assigned] = await decide('under the first', under('SPA'));
      await both('refuses to change it', (e) => e.decide(contract('SPA', 15, 20)));
      const [loosened] = await decide('a contract that leaves both open', contract('SPA', null, null));
      await decide('the project at 25/0, which the contract overrides', set(25, 0));
      const revert = (what: string, seq: number | undefined) =>
        both(what, async (e) => (await e.decide({ kind: 'revert', seq: seq ?? 0, reason: 'Taken back' })).map(content));
      await revert('refuses to take it from the contract', assigned?.seq);
      await decide('the project at 15 °C again', set(15, null));
      await revert('takes the contract back to 15/15', loosened?.seq);
      await revert('takes the first conventions back', first?.seq);

      // The recipe calculates the next file the same way; its plan names what would refuse it.
      const options = { name: 'Gas quality', export: null };
      const recipes = [
        await nat.saveRecipe({ datasetId: ds.id, ...options }),
        await lite.saveRecipe({ datasetId: ds.id, ...options }),
      ];
      expect({ ...recipes[0]?.recipe, savedAt: '' }).toEqual({ ...recipes[1]?.recipe, savedAt: '' });
      const file = (e: EngineClient) => {
        const r = recipes[e === lite ? 1 : 0];
        return { kind: 'bytes' as const, bytes: r?.bytes as Uint8Array, name: r?.fileName ?? '' };
      };
      const planned = (what: string, datasetId: string) =>
        both(what, async (e) => ({ ...(await e.planRecipe(datasetId, file(e))), recipe: null }));
      expect((await planned('the plan', next.id)).problems).toEqual([]);
      await both('the recipe', async (e) =>
        e.awaitJob<RecipeRun>(await e.applyRecipe(next.id, file(e), 'The next month')),
      );
      await rows('the recipe rows', next.id, 'output');
      // The same columns, with the largest peak of each analysis lost: no row adds up.
      const lost = [header, pipeline?.replace('92.2393', '9.22393'), condensate?.replace(',90,', ',9,')];
      const short = await load('short', lost as string[]);
      expect((await planned('the plan of a short file', short.id)).problems).toHaveLength(1);
      // The dataset the recipe ran on is under no contract, so the project's conventions count for it.
      expect(await both('the project at 20/20', (e) => e.decide(set(20, 20)))).toMatchObject({
        message: expect.stringContaining(`of dataset ${next.id} calculates gas properties`) as string,
      });

      // Each engine opens the other's project file, with every digest matching.
      const [byNative, byLite] = [
        await nat.awaitJob<SaveResult>(await nat.saveProject()),
        await lite.awaitJob<SaveResult>(await lite.saveProject()),
      ];
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const own = await openNatively(byNative.bytes as Uint8Array);
      const theirs = await openNatively(byLite.bytes as Uint8Array);
      try {
        const report = await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes: byNative.bytes as Uint8Array, name: 'gas.twp' }),
        );
        for (const r of [report, own.report, theirs.report]) expect(r.checks.filter((c) => !c.ok)).toEqual([]);
        const request = { datasetId: ds.id, stage: 'output' as const, offset: 0, limit: 1000 };
        const want = await lite.getRows(request);
        for (const e of [opener, own.opened.client, theirs.opened.client])
          expect(await e.getRows(request)).toEqual(want);
      } finally {
        stopNative(own.opened);
        stopNative(theirs.opened);
        opener.close();
      }
    } finally {
      close();
    }
  }, 120_000);

  it('refuses gas properties as the TypeScript engine does', async () => {
    const { nat, lite, both, importing, columns, step, decide, close } = await sideBySide();
    try {
      for (const e of [nat, lite]) await e.newProject({ name: 'Refusals', profile: { ...PROFILE } });
      const ds = await importing('oddities', 'oddities.csv', `${GAS_ODDITIES.join('\n')}\n`);
      const schema = await lite.getSchema(ds.id);
      const id = await columns(ds.id);
      const refused = async (what: string, s: unknown) => {
        const said = await both(what, async (e) => {
          await e.awaitJob(await e.applyStep(ds.id, s as StepInput, 'Refused'));
          return 'no refusal';
        });
        expect(said, what).not.toBe('no refusal');
        await both(`${what}, previewed`, (e) => e.previewStep(ds.id, s as StepInput));
      };
      const cases = refusedGasSteps(schema);
      for (const r of cases) await refused(r.what, r.step);
      // What JSON can hold besides: lists of other things, members of other types, and nothing.
      const good = {
        kind: 'gas_properties',
        components: [
          { component: 'methane', column: id('C1') },
          { component: 'ethane', column: id('C2') },
          { component: 'nitrogen', column: id('N2') },
        ],
        unit: 'fraction',
        combustionTemperature: 15,
        meteringTemperature: 15,
        tolerance: 1,
        columns: [{ property: 'gross_volume', name: 'GCV' }],
      };
      const odd: [string, unknown][] = [
        ['nothing but a kind', { kind: 'gas_properties' }],
        ...[
          null,
          5,
          {},
          [null],
          [[]],
          ['c1'],
          [{ component: 5, column: id('C1') }],
          [{ component: 'methane', column: 5 }],
        ].map((components, i): [string, unknown] => [`components ${i}`, { ...good, components }]),
        ...[null, '', 'Fraction', 5, ['%'], { of: '%' }].map((unit, i): [string, unknown] => [
          `unit ${i}`,
          { ...good, unit },
        ]),
        ...[null, true, 'x', [15], 15.549999, -15].map((t, i): [string, unknown] => [
          `combustion ${i}`,
          { ...good, combustionTemperature: t },
        ]),
        ...[null, '15.55', [], 60].map((t, i): [string, unknown] => [
          `metering ${i}`,
          { ...good, meteringTemperature: t },
        ]),
        ...['1', null, [1], 5.000001, -1e-9].map((tolerance, i): [string, unknown] => [
          `tolerance ${i}`,
          { ...good, tolerance },
        ]),
        ...[
          null,
          5,
          [null],
          [5],
          [{ name: 'GCV' }],
          [{ property: 5, name: 'GCV' }],
          [{ property: 'total', name: null }],
        ].map((of, i): [string, unknown] => [`columns ${i}`, { ...good, columns: of }]),
        ['a name of other white space', { ...good, columns: [{ property: 'total', name: '\u00a0\u2003\ufeff' }] }],
        [
          'a name with an emoji twice',
          {
            ...good,
            columns: [
              { property: 'total', name: 'x😀' },
              { property: 'density', name: 'x__' },
            ],
          },
        ],
        ['nothing in any row', { ...good, components: [{ component: 'helium', column: id('He') }], unit: undefined }],
      ];
      for (const [what, s] of odd) await refused(what, s);

      // Rows without a component at all, and with a negative one, are said apart.
      const bare = await importing('bare', 'bare.csv', 'A (%),B (%),N\n,,1\n-1,101,2\n,,3\n');
      const of = await columns(bare.id);
      const nothing = {
        ...good,
        components: [
          { component: 'methane', column: of('A') },
          { component: 'argon', column: of('B') },
        ],
      };
      const { unit: _unit, ...unitless } = nothing;
      expect(await both('no composition', (e) => e.previewStep(bare.id, unitless as StepInput))).toMatchObject({
        error: { message: 'No row has a composition: 2 without any component and 1 with a negative value.' },
      });
      // A step that JSON gives other members and other numbers is the same step.
      await decide('the header put right', {
        kind: 'override_detection',
        datasetId: ds.id,
        columnId: id('CO2'),
        property: 'name',
        value: 'CO2 mol%',
        reason: 'The analyser reports mole percent',
      });
      const all = {
        ...good,
        tolerance: 1.5,
        components: [...good.components, { component: 'carbon-dioxide', column: id('CO2') }],
      };
      await step('the header put right, applied', ds.id, all as StepInput);
      // An empty dataset has nothing to refuse and nothing to calculate.
      const none = await importing('no rows', 'none.csv', 'A (%),B (%)\n1,2\n');
      const at = await columns(none.id);
      await decide('its only row excluded', {
        kind: 'exclude_rows',
        datasetId: none.id,
        rows: [0],
        reason: 'Not needed',
      });
      const over = {
        ...unitless,
        components: [
          { component: 'methane', column: at('A') },
          { component: 'argon', column: at('B') },
        ],
      };
      expect(await both('no rows, previewed', (e) => e.previewStep(none.id, over as StepInput))).toMatchObject({
        ok: true,
        gas: { rows: 0, calculated: 0, largest: null },
      });
      await step('no rows, applied', none.id, over as StepInput);
    } finally {
      close();
    }
  }, 120_000);

  it('calculates the properties of generated compositions as the TypeScript engine does', async () => {
    const { nat, lite, both, importing, columns, step, close } = await sideBySide();
    const seen = new Map<string, number>();
    const count = (what: string, n = 1) => seen.set(what, (seen.get(what) ?? 0) + n);
    try {
      for (const e of [nat, lite]) await e.newProject({ name: 'Generated', profile: { ...PROFILE } });
      for (let seed = 1; seed <= 60; seed++) {
        const d = draws(seed);
        const drawn = drawnGas(d);
        const ds = await importing(`${seed}: import`, `gas-${seed}.csv`, drawn.text);
        const id = await columns(ds.id);
        for (let n = 1; n <= 2; n++) {
          const properties = GAS_PROPERTIES.filter(() => d.chance(0.7));
          const s: StepInput = {
            kind: 'gas_properties',
            components: drawn.components.map((component, i) => ({ component, column: id(`G${i + 1}`) })),
            ...(drawn.unit === null ? {} : { unit: drawn.unit }),
            combustionTemperature: d.pick([0, 15, 15.55, 20, 25]),
            meteringTemperature: d.pick([0, 15, 15.55, 20]),
            tolerance: d.pick([0.01, 1, 1, 5]),
            columns: (properties.length === 0 ? ['total' as const] : properties).map((property) => ({
              property,
              name: `${property} ${n}`,
            })),
          };
          const { gas } = await both(`${seed}: preview ${n}`, (e) => e.previewStep(ds.id, s));
          if (gas === undefined) {
            count('refused');
            continue;
          }
          for (const k of ['calculated', 'empty', 'negative', 'outside', 'compressed', 'blanks'] as const)
            count(k, gas[k]);
          await step(`${seed}: apply ${n}`, ds.id, s);
        }
        await both(`${seed}: rows`, (e) => e.getRows({ datasetId: ds.id, stage: 'working', offset: 0, limit: 1000 }));
      }
      // The drawing reaches every kind of row.
      const kinds = ['calculated', 'empty', 'negative', 'outside', 'compressed', 'blanks', 'refused'];
      expect(kinds.filter((k) => (seen.get(k) ?? 0) < 3)).toEqual([]);
    } finally {
      close();
    }
  }, 120_000);

  it('calculates LNG energies as the TypeScript engine does: values, edits, checks, conventions, recipes and project files', async () => {
    const { nat, lite, both, importing, columns, decide, close } = await sideBySide();
    const load = (what: string, lines: readonly string[]) => importing(what, `${what}.csv`, `${lines.join('\n')}\n`);
    const preview = (what: string, datasetId: string, s: unknown) =>
      both(what, (e) => e.previewStep(datasetId, s as StepInput));
    const apply = (what: string, datasetId: string, s: unknown) =>
      both(what, async (e) => {
        const r = await e.awaitJob<StepResult>(await e.applyStep(datasetId, s as StepInput, 'For the energy invoice'));
        return { ...r, audit: content(r.audit) };
      });
    const rows = (what: string, datasetId: string, stage: 'working' | 'output' = 'working') =>
      both(what, (e) => e.getRows({ datasetId, stage, offset: 0, limit: 1000 }));
    const conventions = (over: Partial<Conventions>): Decision => ({
      kind: 'set_conventions',
      conventions: { ...NO_CONVENTIONS, ...over },
      reason: 'Sales contract, clause 4',
    });
    try {
      for (const e of [nat, lite]) await e.newProject({ name: 'Cargoes', profile: { ...PROFILE } });
      await both('the components', (e) => e.listGasComponents());
      const ds = await load('unloadings', LNG_LOG);
      const next = await load('next', LNG_LOG.slice(0, 4));
      const schema = await lite.getSchema(ds.id);
      const id = await columns(ds.id);
      const step = lngLogStep(schema);
      const { vapour: _vapour, engineRoom: _engineRoom, stated: _stated, ...alone } = step;
      const byGauge = {
        temperature: id('Gas temp'),
        pressure: id('Gas gauge'),
        atmosphere: id('Atmosphere'),
        gas: 'methane',
        meteringTemperature: 15,
      };
      const energy = { columns: [{ output: 'delivered_energy', name: 'E' }] };
      // Every unit of energy, both ways of taking the gas, and each pair of reference temperatures.
      for (const energyUnit of LNG_ENERGY_UNITS) await preview(`in ${energyUnit}`, ds.id, { ...step, energyUnit });
      await preview('the LNG alone', ds.id, { ...alone, ...energy });
      await preview('as loaded', ds.id, { ...step, transfer: 'loading' });
      for (const metering of [0, 15, 15.55, 20]) {
        for (const combustion of [0, 15, 15.55, 20, 25]) {
          await preview(`${combustion}/${metering} °C`, ds.id, {
            ...step,
            ...energy,
            combustionTemperature: combustion,
            vapour: { ...byGauge, meteringTemperature: metering },
          });
        }
      }
      const applied = await apply('applied', ds.id, step);
      expect(applied.lng).toMatchObject({ rows: 13, calculated: 4, blanks: 2, noEngineRoom: 1 });
      const gauge = { ...step, vapour: byGauge, columns: [{ output: 'vapour_energy', name: ' Gas by gauge ' }] };
      const second = await apply('the gas by gauge applied', ds.id, gauge);
      for (const stage of ['working', 'output'] as const) {
        await both(`${stage} schema`, (e) => e.getSchema(ds.id, stage));
        await rows(`${stage} rows`, ds.id, stage);
      }
      const statements = await load('statements', LNG_STATEMENTS);
      const stated = lngStatementStep(await lite.getSchema(statements.id));
      await apply('a stated quality applied', statements.id, stated);
      await rows('rows of a stated quality', statements.id);
      await both('the log', async (e) => (await e.listAudit({ action: ['step.apply'] })).items.map(content));
      const energies = `${id('Before')}~lng_Energy`;
      await both('statistics', (e) => e.getColumnStats(ds.id, energies));
      await both('lineage', async (e) => {
        const l = await e.explainCell(ds.id, 1, energies);
        return { ...l, history: l.history.map(({ at: _at, ...h }) => h) };
      });
      await both('checks', async (e) => (await e.awaitJob<CheckSummary>(await e.runChecks(ds.id))).issues);

      // Edited and excluded rows are read as they then stand; later steps read the new columns.
      const edit = (rowId: number, name: string, text: string): Decision => ({
        kind: 'edit_cell',
        datasetId: ds.id,
        rowId,
        columnId: id(name),
        value: { text },
        reason: 'Read from the certificate',
      });
      await decide('an edit that completes a composition', edit(5, 'Ethane', '6'));
      await decide('an edit that empties a cell', edit(0, 'Engine room', ''));
      await decide('an edit past the largest number', edit(2, 'Engine room', '1e308'));
      await rows('rows after the edits', ds.id);
      await decide('an exclusion', { kind: 'exclude_rows', datasetId: ds.id, rows: [3, 6], reason: 'Not a cargo' });
      await rows('rows after the exclusion', ds.id);
      await preview('previewed with rows excluded', ds.id, { ...step, columns: [{ output: 'mass', name: 'Again' }] });
      await apply('a calculation on them', ds.id, {
        kind: 'calculate',
        name: 'Both gases',
        expression: {
          op: 'add',
          left: { column: `${id('Before')}~lng_Gas_energy` },
          right: { column: `${id('Before')}~lng_Gas_by_gauge` },
        },
      });
      await apply('a conversion of them', ds.id, {
        kind: 'convert_unit',
        columnId: energies,
        toUnit: 'MWh',
        mode: 'add_column',
      });
      await apply('a filter on them', ds.id, { kind: 'filter', predicate: { column: energies, op: 'not_null' } });
      await rows('the rows left', ds.id, 'output');
      await both('refuses to remove the step', (e) => e.removeStep(ds.id, applied.step.id, 'Not needed'));
      await both('an export', async (e) => {
        const r = await e.awaitJob<ExportResult>(await e.exportData({ datasetId: ds.id, profile: 'csv' }));
        return { csv: readZip(r.bytes as Uint8Array).readText('data.csv'), dataset: r.manifest.dataset };
      });

      // Conventions that a step contradicts are refused, and steps that contradict them.
      for (const over of [{ combustionTemperature: 25 }, { meteringTemperature: 0 }, { energyUnit: 'GJ' }] as const)
        await both(`${Object.keys(over)[0]} against the steps`, (e) => e.decide(conventions(over)));
      const same = { combustionTemperature: 15, meteringTemperature: 15 } as const;
      await both('MMBtu against the step in MWh', (e) => e.decide(conventions({ ...same, energyUnit: 'MMBtu' })));
      await both('the step in MWh goes', async (e) => content(await e.removeStep(statements.id, 's3', 'One unit')));
      await decide('conventions as the steps', conventions({ ...same, energyUnit: 'MMBtu' }));
      await preview('previews no other unit', statements.id, stated);
      await both('applies no other unit', async (e) =>
        e.awaitJob(await e.applyStep(statements.id, stated as StepInput, 'Not allowed')),
      );
      await preview('previews no other combustion', ds.id, { ...step, combustionTemperature: 0 });
      await preview('previews no other metering', ds.id, { ...gauge, vapour: { ...byGauge, meteringTemperature: 20 } });
      const contract = (name: string, over: Partial<Conventions>): Decision => ({
        kind: 'set_contract',
        name,
        conventions: { ...NO_CONVENTIONS, ...over },
        reason: 'Signed 2026-03-01',
      });
      const under = (datasetId: string, name: string): Decision => ({
        kind: 'assign_contract',
        datasetId,
        contract: name,
        reason: 'Cargoes under this contract',
      });
      await decide('a contract in kWh', contract('Hub', { energyUnit: 'kWh' }));
      await decide('a contract in MMBtu', contract('SPA', { energyUnit: 'MMBtu' }));
      await both('refuses the contract in kWh', (e) => e.decide(under(ds.id, 'Hub')));
      await decide('under the contract in MMBtu', under(ds.id, 'SPA'));
      await both('refuses to change it to kWh', (e) => e.decide(contract('SPA', { energyUnit: 'kWh' })));
      await decide('the statements under the contract in kWh', under(statements.id, 'Hub'));
      await apply('the step in MWh again', statements.id, stated);

      // The recipe calculates the next file the same way; its plan names what would refuse it.
      await both('the later step cannot go', (e) => e.removeStep(ds.id, second.step.id, 'One way of taking the gas'));
      const options = { name: 'Cargo energy', export: null };
      const recipes = [
        await nat.saveRecipe({ datasetId: ds.id, ...options }),
        await lite.saveRecipe({ datasetId: ds.id, ...options }),
      ];
      expect({ ...recipes[0]?.recipe, savedAt: '' }).toEqual({ ...recipes[1]?.recipe, savedAt: '' });
      const file = (e: EngineClient) => {
        const r = recipes[e === lite ? 1 : 0];
        return { kind: 'bytes' as const, bytes: r?.bytes as Uint8Array, name: r?.fileName ?? '' };
      };
      const planned = (what: string, datasetId: string) =>
        both(what, async (e) => ({ ...(await e.planRecipe(datasetId, file(e))), recipe: null }));
      expect((await planned('the plan', next.id)).problems).toEqual([]);
      await both('the recipe', async (e) =>
        e.awaitJob<RecipeRun>(await e.applyRecipe(next.id, file(e), 'The next month')),
      );
      await rows('the recipe rows', next.id, 'output');
      // The same columns with every cargo at the temperature of its gas: the first step gives none an energy.
      const warm = LNG_LOG.slice(0, 4).map((l) => l.replace(/,-16\d\.\d+,|,-159\.4,/, ',-130.5,'));
      const other = await load('warm', warm);
      expect((await planned('the plan of a warm file', other.id)).problems).toHaveLength(1);

      // Each engine opens the other's project file, with every digest matching.
      const [byNative, byLite] = [
        await nat.awaitJob<SaveResult>(await nat.saveProject()),
        await lite.awaitJob<SaveResult>(await lite.saveProject()),
      ];
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const own = await openNatively(byNative.bytes as Uint8Array);
      const theirs = await openNatively(byLite.bytes as Uint8Array);
      try {
        const report = await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes: byNative.bytes as Uint8Array, name: 'lng.twp' }),
        );
        for (const r of [report, own.report, theirs.report]) expect(r.checks.filter((c) => !c.ok)).toEqual([]);
        const request = { datasetId: ds.id, stage: 'output' as const, offset: 0, limit: 1000 };
        const want = await lite.getRows(request);
        for (const e of [opener, own.opened.client, theirs.opened.client])
          expect(await e.getRows(request)).toEqual(want);
      } finally {
        stopNative(own.opened);
        stopNative(theirs.opened);
        opener.close();
      }
    } finally {
      close();
    }
  }, 120_000);

  it('refuses LNG energies as the TypeScript engine does', async () => {
    const { nat, lite, both, importing, columns, step, decide, close } = await sideBySide();
    try {
      for (const e of [nat, lite]) await e.newProject({ name: 'Refusals', profile: { ...PROFILE } });
      const ds = await importing('oddities', 'oddities.csv', `${LNG_ODDITIES.join('\n')}\n`);
      const schema = await lite.getSchema(ds.id);
      const id = await columns(ds.id);
      const refused = async (what: string, s: unknown) => {
        const said = await both(what, async (e) => {
          await e.awaitJob(await e.applyStep(ds.id, s as StepInput, 'Refused'));
          return 'no refusal';
        });
        expect(said, what).not.toBe('no refusal');
        await both(`${what}, previewed`, (e) => e.previewStep(ds.id, s as StepInput));
      };
      for (const r of refusedLngSteps(schema)) await refused(r.what, r.step);
      // What JSON can hold besides: members of other types, lists of other things, and nothing.
      const vapour = { temperature: id('T gas'), pressure: id('P'), gas: 'methane', meteringTemperature: 15 };
      const quality = {
        components: [
          { component: 'methane', column: id('C1') },
          { component: 'ethane', column: id('C2') },
          { component: 'nitrogen', column: id('N2') },
          { component: 'propane', column: id('C3') },
        ],
        tolerance: 1,
        temperature: id('T'),
      };
      const good = {
        kind: 'lng_energy',
        transfer: 'unloading',
        volume: { transferred: id('Net') },
        quality,
        combustionTemperature: 15,
        vapour,
        energyUnit: 'MMBtu',
        columns: [{ output: 'delivered_energy', name: 'Energy' }],
      };
      const each = (what: string, given: unknown[], put: (v: unknown) => object): [string, unknown][] =>
        given.map((v, i) => [`${what} ${i}`, { ...good, ...put(v) }]);
      const anything = [null, true, 7, 'x', [], {}, [null], { of: 'x' }];
      const odd: [string, unknown][] = [
        ['nothing but a kind', { kind: 'lng_energy' }],
        ...each('transfer', [...anything, 'Loading'], (transfer) => ({ transfer })),
        ...each('volume', [...anything, { transferred: 5 }, { before: id('Net'), after: null }], (volume) => ({
          volume,
        })),
        ...each('quality', [...anything, { components: null }, { components: [], temperature: 5 }], (v) => ({
          quality: v,
        })),
        ...each('components', [...anything, [{ component: 5, column: id('C1') }], ['c1']], (components) => ({
          quality: { ...quality, components },
        })),
        ...each('share unit', [...anything, 'Fraction'], (unit) => ({ quality: { ...quality, unit } })),
        ...each('tolerance', [...anything, '1', 5.000001, -1e-9], (tolerance) => ({
          quality: { ...quality, tolerance },
        })),
        ...each('LNG temperature', [...anything, id('T warm')], (temperature) => ({
          quality: { ...quality, temperature },
        })),
        ...each('combustion', [...anything, 15.549999, -15, [15]], (t) => ({ combustionTemperature: t })),
        ...each('vapour', [...anything, { energy: 5 }, { energy: id('T') }], (v) => ({ vapour: v })),
        ...each('gas', [...anything, 'Methane'], (gas) => ({ vapour: { ...vapour, gas } })),
        ...each('metering', [...anything, 25, '15'], (t) => ({ vapour: { ...vapour, meteringTemperature: t } })),
        ...each('atmosphere', anything, (atmosphere) => ({ vapour: { ...vapour, atmosphere } })),
        ...each('engine room', [...anything, id('Net')], (engineRoom) => ({ engineRoom })),
        ...each('stated', [...anything, { energy: null }, { density: id('D'), energy: 5 }], (stated) => ({ stated })),
        ...each('energy unit', [...anything, 'mmbtu', 'Btu'], (energyUnit) => ({ energyUnit })),
        ...each('new columns', [...anything, [{ output: 5, name: 'E' }], [{ output: 'mass', name: null }]], (of) => ({
          columns: of,
        })),
        ['a name of other white space', { ...good, columns: [{ output: 'mass', name: '\u00a0\u2003\ufeff' }] }],
        [
          'a name with an emoji twice',
          {
            ...good,
            columns: [
              { output: 'mass', name: 'x😀' },
              { output: 'lng_energy', name: 'x__' },
            ],
          },
        ],
      ];
      for (const [what, s] of odd) await refused(what, s);
      // A null where a member may be left out is a member of the wrong type.
      expect(
        await both('a null engine room', (e) => e.previewStep(ds.id, { ...good, engineRoom: null } as never)),
      ).toMatchObject({ ok: false });

      // Of several reasons that a register gives, the one of the most rows is named, and the first of equals.
      const several = await importing(
        'several reasons',
        'several.csv',
        'V (m3),D (kg/m3),H (MJ/kg)\n,450,54\n-1,450,54\n1,,54\n1,450,0\n1,450,-2\n',
      );
      const of = await columns(several.id);
      const { vapour: _vapour, ...bare } = good;
      const quantities = {
        ...bare,
        volume: { transferred: of('V') },
        quality: { density: of('D'), grossMass: of('H') },
      };
      expect(await both('several reasons', (e) => e.previewStep(several.id, quantities as StepInput))).toMatchObject({
        error: { message: 'No row has an energy delivered: row 2 has -1 in V, which cannot be.' },
      });
      await decide('the row of a negative volume excluded', {
        kind: 'exclude_rows',
        datasetId: several.id,
        rows: [1],
        reason: 'Not a cargo',
      });
      expect(await both('as many of each', (e) => e.previewStep(several.id, quantities as StepInput))).toMatchObject({
        error: { message: 'No row has an energy delivered: row 1 has no value in V.' },
      });
      // An empty dataset has nothing to refuse and nothing to calculate.
      await decide('no row left', {
        kind: 'exclude_rows',
        datasetId: several.id,
        rows: [0, 2, 3, 4],
        reason: 'Not needed',
      });
      expect(await both('no rows, previewed', (e) => e.previewStep(several.id, quantities as StepInput))).toMatchObject(
        {
          ok: true,
          lng: { rows: 0, calculated: 0, total: null, gaps: [] },
        },
      );
      await step('no rows, applied', several.id, quantities as StepInput);
    } finally {
      close();
    }
  }, 120_000);

  it('calculates the energies of generated registers of LNG cargoes as the TypeScript engine does', async () => {
    const { nat, lite, both, importing, columns, step, close } = await sideBySide();
    const seen = new Map<string, number>();
    const count = (what: string, n = 1) => seen.set(what, (seen.get(what) ?? 0) + n);
    try {
      for (const e of [nat, lite]) await e.newProject({ name: 'Generated', profile: { ...PROFILE } });
      for (let seed = 1; seed <= 100; seed++) {
        const drawn = drawnLng(draws(seed));
        const ds = await importing(`${seed}: import`, `lng-${seed}.csv`, drawn.text);
        const s = drawn.step(await columns(ds.id));
        const { lng, error } = await both(`${seed}: preview`, (e) => e.previewStep(ds.id, s));
        if (lng === undefined) {
          count('refused');
          expect(error?.message, `seed ${seed}`).toMatch(/^No row has an energy delivered: /);
          continue;
        }
        for (const k of ['calculated', 'blanks', 'noEngineRoom'] as const) count(k, lng[k]);
        for (const g of lng.gaps) count(g.reason, g.rows);
        if (lng.stated !== null) count('stated', lng.stated.rows);
        await step(`${seed}: apply`, ds.id, s);
        await both(`${seed}: rows`, (e) => e.getRows({ datasetId: ds.id, stage: 'working', offset: 0, limit: 1000 }));
      }
      // The drawing reaches every kind of row.
      const reasons = ['missing', 'impossible', 'direction', 'outside', 'limits'];
      const kinds = [...reasons, 'calculated', 'blanks', 'noEngineRoom', 'stated'];
      expect(kinds.filter((k) => (seen.get(k) ?? 0) < 3)).toEqual([]);
    } finally {
      close();
    }
  }, 120_000);

  it('calculates boil-off as the TypeScript engine does: values, edits, checks, recipes and project files', async () => {
    const { nat, lite, both, importing, columns, decide, close } = await sideBySide();
    const load = (what: string, lines: readonly string[]) => importing(what, `${what}.csv`, `${lines.join('\n')}\n`);
    const preview = (what: string, datasetId: string, s: unknown) =>
      both(what, (e) => e.previewStep(datasetId, s as StepInput));
    const apply = (what: string, datasetId: string, s: unknown) =>
      both(what, async (e) => {
        const r = await e.awaitJob<StepResult>(await e.applyStep(datasetId, s as StepInput, 'For the charter account'));
        return { ...r, audit: content(r.audit) };
      });
    const rows = (what: string, datasetId: string, stage: 'working' | 'output' = 'working') =>
      both(what, (e) => e.getRows({ datasetId, stage, offset: 0, limit: 1000 }));
    try {
      for (const e of [nat, lite]) await e.newProject({ name: 'Voyages', profile: { ...PROFILE } });
      const ds = await load('noon', NOON_REPORTS);
      const next = await load('next', [NOON_REPORTS[0], ...NOON_REPORTS.slice(3)] as string[]);
      const schema = await lite.getSchema(ds.id);
      const id = await columns(ds.id);
      const step = noonReportStep(schema);
      const { base: _base, guarantee: _guarantee, ...bare } = step;
      const some = (...outputs: string[]) => ({ columns: outputs.map((output) => ({ output, name: `N ${output}` })) });
      const total = some('per_day', 'mean_per_day', 'total_boil_off', 'last_reading');
      await preview('no base and no guarantee', ds.id, { ...bare, ...total });
      await preview('all rows as one series', ds.id, { ...bare, ...total, readings: { ...step.readings, by: [] } });
      await preview('a series for each capacity and guarantee', ds.id, {
        ...bare,
        ...total,
        readings: { ...step.readings, by: [id('Capacity'), id('Guaranteed'), id('Voyage')] },
      });
      for (const limit of [{ share: 0 }, { share: 0.15 }, { amount: 0 }, { amount: 207.37425 }]) {
        for (const base of [{ value: 138_249.5 }, { reading: 'first' }, { column: id('Capacity') }]) {
          await preview(`${JSON.stringify(limit)} of ${JSON.stringify(base)}`, ds.id, {
            ...step,
            base,
            guarantee: { limit },
          });
        }
      }
      const applied = await apply('applied', ds.id, step);
      expect(applied.boilOff).toMatchObject({ rows: 13, calculated: 8, series: 2, noTotals: 1 });
      const second = await apply('by the stated hours, applied', ds.id, statedHoursStep(schema));
      expect(second.boilOff).toMatchObject({ clock: 'stated', statedTime: { row: 4 } });
      for (const stage of ['working', 'output'] as const) {
        await both(`${stage} schema`, (e) => e.getSchema(ds.id, stage));
        await rows(`${stage} rows`, ds.id, stage);
      }
      const passages = await load('passages', LNG_PASSAGES);
      await apply('passages applied', passages.id, passageStep(await lite.getSchema(passages.id)));
      await rows('rows of passages', passages.id);
      const tank = await load('tank', TANK_BY_MASS);
      await apply('a tank by mass applied', tank.id, tankStep(await lite.getSchema(tank.id)));
      await rows('rows of a tank by mass', tank.id);
      const noon = 'csv_lng_noon_reports.csv';
      const log = await importing('log', noon, new TextDecoder().decode(fixtureBytes(noon)));
      for (const clock of ['utc', 'stated'] as const) {
        await apply(`a log by ${clock}`, log.id, noonLogStep(await lite.getSchema(log.id), clock));
      }
      await rows('rows of a log', log.id);
      await both('the log', async (e) => (await e.listAudit({ action: ['step.apply'] })).items.map(content));
      const perDay = `${id('On board')}~boil_Per_day`;
      const last = `${id('On board')}~boil_Last`;
      await both('statistics', (e) => e.getColumnStats(ds.id, perDay));
      await both('statistics of the last readings', (e) => e.getColumnStats(ds.id, last));
      await both('lineage', async (e) => {
        const l = await e.explainCell(ds.id, 6, perDay);
        return { ...l, history: l.history.map(({ at: _at, ...h }) => h) };
      });
      await both('checks', async (e) => (await e.awaitJob<CheckSummary>(await e.runChecks(ds.id))).issues);

      // Edited and excluded rows are read as they then stand; later steps read the new columns.
      const edit = (rowId: number, name: string, text: string): Decision => ({
        kind: 'edit_cell',
        datasetId: ds.id,
        rowId,
        columnId: id(name),
        value: { text },
        reason: 'Read from the log of the ship',
      });
      await decide('an edit that puts digits right', edit(9, 'On board', '2790'));
      await decide('an edit that takes a reading away', edit(4, 'On board', ''));
      await decide('an edit that moves a reading to another voyage', edit(8, 'Voyage', '12L'));
      await decide('an edit past the largest number', edit(10, 'Loaded', '1e308'));
      await rows('rows after the edits', ds.id);
      await decide('an exclusion', { kind: 'exclude_rows', datasetId: ds.id, rows: [2, 3], reason: 'Sent twice' });
      await rows('rows after the exclusion', ds.id);
      await decide('a passage excluded', {
        kind: 'exclude_rows',
        datasetId: passages.id,
        rows: [0, 4],
        reason: 'Not a passage',
      });
      await rows('passages after an exclusion', passages.id);
      await preview('previewed with rows excluded', ds.id, { ...step, ...some('rate', 'total_excess') });
      await preview('passages previewed with rows excluded', passages.id, {
        ...passageStep(await lite.getSchema(passages.id)),
        ...some('excess'),
      });
      await apply('a calculation on them', ds.id, {
        kind: 'calculate',
        name: 'Half',
        expression: { op: 'divide', left: { column: perDay }, right: { value: 2 } },
      });
      await apply('a conversion of them', ds.id, {
        kind: 'convert_unit',
        columnId: perDay,
        toUnit: 'bbl/d',
        mode: 'add_column',
      });
      // A step that reads a column which another one makes: the boil-off of the boil-off's own totals.
      await apply('a step on a step', ds.id, {
        kind: 'boil_off',
        readings: { quantity: `${id('On board')}~boil_Total`, time: id('Reported'), by: [id('Voyage')] },
        columns: [{ output: 'per_day', name: 'Of the totals' }],
      });
      await rows('rows of a step on a step', ds.id);
      await apply('a filter on them', ds.id, { kind: 'filter', predicate: { column: last, op: 'eq', value: true } });
      await rows('the rows left', ds.id, 'output');
      await both('refuses to remove the step', (e) => e.removeStep(ds.id, applied.step.id, 'Not needed'));
      await both('an export', async (e) => {
        const r = await e.awaitJob<ExportResult>(await e.exportData({ datasetId: ds.id, profile: 'csv' }));
        return { csv: readZip(r.bytes as Uint8Array).readText('data.csv'), dataset: r.manifest.dataset };
      });

      // The recipe reads the next voyage's file the same way; its plan names what would refuse it.
      const options = { name: 'Boil-off', export: null };
      const recipes = [
        await nat.saveRecipe({ datasetId: ds.id, ...options }),
        await lite.saveRecipe({ datasetId: ds.id, ...options }),
      ];
      expect({ ...recipes[0]?.recipe, savedAt: '' }).toEqual({ ...recipes[1]?.recipe, savedAt: '' });
      const file = (e: EngineClient) => {
        const r = recipes[e === lite ? 1 : 0];
        return { kind: 'bytes' as const, bytes: r?.bytes as Uint8Array, name: r?.fileName ?? '' };
      };
      const planned = (what: string, datasetId: string) =>
        both(what, async (e) => ({ ...(await e.planRecipe(datasetId, file(e))), recipe: null }));
      expect((await planned('the plan', next.id)).problems).toEqual([]);
      await both('the recipe', async (e) =>
        e.awaitJob<RecipeRun>(await e.applyRecipe(next.id, file(e), 'The next voyage')),
      );
      await rows('the recipe rows', next.id, 'output');
      const single = await load('single', [
        NOON_REPORTS[0],
        NOON_REPORTS[1]?.replace(',,,,,', ',0,0,24,0,'),
      ] as string[]);
      expect((await planned('the plan of one report', single.id)).problems).toHaveLength(1);

      // Each engine opens the other's project file, with every digest matching.
      const [byNative, byLite] = [
        await nat.awaitJob<SaveResult>(await nat.saveProject()),
        await lite.awaitJob<SaveResult>(await lite.saveProject()),
      ];
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const own = await openNatively(byNative.bytes as Uint8Array);
      const theirs = await openNatively(byLite.bytes as Uint8Array);
      try {
        const report = await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes: byNative.bytes as Uint8Array, name: 'boil-off.twp' }),
        );
        for (const r of [report, own.report, theirs.report]) expect(r.checks.filter((c) => !c.ok)).toEqual([]);
        for (const datasetId of [ds.id, passages.id, tank.id]) {
          const request = { datasetId, stage: 'working' as const, offset: 0, limit: 1000 };
          const want = await lite.getRows(request);
          for (const e of [opener, own.opened.client, theirs.opened.client])
            expect(await e.getRows(request)).toEqual(want);
        }
      } finally {
        stopNative(own.opened);
        stopNative(theirs.opened);
        opener.close();
      }
    } finally {
      close();
    }
  }, 120_000);

  it('refuses boil-off steps as the TypeScript engine does', async () => {
    const { nat, lite, both, importing, columns, step, decide, close } = await sideBySide();
    try {
      for (const e of [nat, lite]) await e.newProject({ name: 'Refusals', profile: { ...PROFILE } });
      const ds = await importing('oddities', 'oddities.csv', `${BOIL_OFF_ODDITIES.join('\n')}\n`);
      const schema = await lite.getSchema(ds.id);
      const id = await columns(ds.id);
      const refused = async (what: string, s: unknown) => {
        const said = await both(what, async (e) => {
          await e.awaitJob(await e.applyStep(ds.id, s as StepInput, 'Refused'));
          return 'no refusal';
        });
        expect(said, what).not.toBe('no refusal');
        await both(`${what}, previewed`, (e) => e.previewStep(ds.id, s as StepInput));
      };
      for (const r of refusedBoilOffSteps(schema)) await refused(r.what, r.step);
      // What JSON can hold besides: members of other types, lists of other things, and nothing.
      const readings = { quantity: id('On board'), time: id('Reported'), by: [id('Voyage')] };
      const passage = { before: id('On board'), after: id('Later') };
      const good = {
        kind: 'boil_off',
        readings,
        base: { value: 1000 },
        guarantee: { limit: { share: 0.15 }, uncounted: id('Since') },
        columns: [{ output: 'per_day', name: 'Per day' }],
      };
      expect(await both('the step itself', (e) => e.previewStep(ds.id, good as StepInput))).toMatchObject({ ok: true });
      const each = (what: string, given: unknown[], put: (v: unknown) => object): [string, unknown][] =>
        given.map((v, i) => [`${what} ${i}`, { ...good, ...put(v) }]);
      const anything = [null, true, 7, 'x', [], {}, [null], { of: 'x' }];
      const odd: [string, unknown][] = [
        ['nothing but a kind', { kind: 'boil_off' }],
        ...each('readings', [...anything, { ...readings, quantity: 5 }, { ...readings, before: null }], (v) => ({
          readings: v,
        })),
        ...each('series', [null, true, 7, 'x', {}, [null], ['x', 5], [[]]], (by) => ({
          readings: { ...readings, by },
        })),
        ...each('a time', [...anything, id('On board')], (time) => ({ readings: { ...readings, time } })),
        ...each('an end', [...anything, id('On board')], (end) => ({
          readings: { ...passage, start: id('Reported'), end },
        })),
        ...each('a time that is stated', [...anything, id('Later')], (duration) => ({ duration })),
        ...each('put in', [...anything, id('Weighed')], (added) => ({ added })),
        ...each('taken out', [...anything, id('Weighed')], (removed) => ({ removed })),
        ...each(
          'base',
          [
            ...anything,
            { value: null },
            { value: -1e-9 },
            { value: 1, column: 5 },
            { column: null },
            { reading: null },
          ],
          (base) => ({ base }),
        ),
        ...each('base column', [id('Weighed'), id('Level'), id('Voyage'), 'x'], (column) => ({ base: { column } })),
        ...each(
          'guarantee',
          [...anything, { limit: null }, { limit: [] }, { limit: { amount: '5' } }],
          (guarantee) => ({
            guarantee,
          }),
        ),
        ...each(
          'limit',
          [{ share: null }, { share: -1e-9 }, { share: [] }, { amount: {} }, { amount: true }, { column: 5 }],
          (limit) => ({ guarantee: { limit } }),
        ),
        ...each('limit column', [id('Since'), id('Level'), id('Voyage'), 'x'], (column) => ({
          guarantee: { limit: { column } },
        })),
        ...each('not counted', [...anything, id('Later'), id('Reported')], (uncounted) => ({
          guarantee: { limit: { amount: 5 }, uncounted },
        })),
        ...each('new columns', [...anything, [{ output: 5, name: 'E' }], [{ output: 'days', name: null }]], (of) => ({
          columns: of,
        })),
        ['a name of other white space', { ...good, columns: [{ output: 'days', name: '\u00a0\u2003\ufeff' }] }],
        [
          'a name with an emoji twice',
          {
            ...good,
            columns: [
              { output: 'days', name: 'x😀' },
              { output: 'per_day', name: 'x__' },
            ],
          },
        ],
      ];
      for (const [what, s] of odd) await refused(what, s);

      // Of several reasons that a log gives, the one of the most rows is named, and the first of equals.
      const several = await importing(
        'several reasons',
        'several.csv',
        'A (m3),B (m3),Took (h),Off (h)\n,1,24,\n9,-1,24,\n9,8,,\n9,-8,24,\n9,8,24,30\n9,8,0,\n9,8,24,36\n',
      );
      const of = await columns(several.id);
      const passages = {
        kind: 'boil_off',
        readings: { before: of('A'), after: of('B') },
        duration: of('Took'),
        guarantee: { limit: { amount: 1 }, uncounted: of('Off') },
        columns: [{ output: 'excess', name: 'Excess' }],
      };
      const exclude = (what: string, out: number[]) =>
        decide(what, { kind: 'exclude_rows', datasetId: several.id, rows: out, reason: 'Not a passage' });
      const why = async (what: string) =>
        (await both(what, (e) => e.previewStep(several.id, passages as StepInput))).error?.message;
      const NONE = 'No row has all the values the step calculates: ';
      expect(await why('two of each')).toBe(`${NONE}row 1 has no value in A.`);
      await exclude('one of the missing', [0]);
      expect(await why('fewer missing')).toBe(`${NONE}row 2 has -1 in B, which cannot be.`);
      await exclude('one of the impossible', [1]);
      expect(await why('fewer impossible')).toBe(
        `${NONE}up to row 5, 1.25 days in Off do not count, which is longer than the time there was.`,
      );
      await exclude('one of the too long', [4]);
      expect(await why('one of each')).toBe(`${NONE}row 3 has no value in Took.`);
      await exclude('all but no time', [2, 3, 6]);
      expect(await why('no time')).toBe(`${NONE}the passage in row 6 took no time.`);
      // An empty dataset has nothing to refuse and nothing to calculate.
      await exclude('no row left', [5]);
      expect(await both('no rows, previewed', (e) => e.previewStep(several.id, passages as StepInput))).toMatchObject({
        ok: true,
        boilOff: { rows: 0, calculated: 0, series: null, total: null, gaps: [] },
      });
      await step('no rows, applied', several.id, passages as StepInput);
    } finally {
      close();
    }
  }, 120_000);

  it('calculates the boil-off of generated readings and passages as the TypeScript engine does', async () => {
    const { nat, lite, both, importing, columns, step, decide, close } = await sideBySide();
    const seen = new Map<string, number>();
    const count = (what: string, n = 1) => seen.set(what, (seen.get(what) ?? 0) + n);
    try {
      for (const e of [nat, lite]) await e.newProject({ name: 'Generated', profile: { ...PROFILE } });
      for (let seed = 1; seed <= 150; seed++) {
        const drawn = drawnBoilOff(draws(seed));
        const ds = await importing(`${seed}: import`, `boil-off-${seed}.csv`, drawn.text);
        if (drawn.excluded.length > 0) {
          const reason = 'Not a reading';
          await decide(`${seed}: exclusion`, { kind: 'exclude_rows', datasetId: ds.id, rows: drawn.excluded, reason });
          count('excluded', drawn.excluded.length);
        }
        const s = drawn.step(await columns(ds.id));
        const { boilOff, error } = await both(`${seed}: preview`, (e) => e.previewStep(ds.id, s));
        if (boilOff === undefined) {
          count('refused');
          expect(error?.message, `seed ${seed}`).toMatch(/^No (row has all the values|reading has one before it)/);
          continue;
        }
        count(boilOff.clock);
        count(boilOff.unit);
        count(boilOff.series === null ? 'passages' : 'readings');
        count('calculated', boilOff.calculated);
        count('noTotals', boilOff.noTotals);
        for (const g of boilOff.gaps) count(g.reason, g.rows);
        if (boilOff.rises !== null) count('rises', boilOff.rises.rows);
        if (boilOff.statedTime !== null) count('statedTime');
        if (boilOff.guarantee !== null) count('above', boilOff.guarantee.above);
        await step(`${seed}: apply`, ds.id, s);
        await both(`${seed}: rows`, (e) => e.getRows({ datasetId: ds.id, stage: 'working', offset: 0, limit: 1000 }));
      }
      // The drawing reaches every kind of row and of time.
      const reasons = ['missing', 'impossible', 'backwards', 'uncounted', 'no_time'];
      const clocks = ['stated', 'instants', 'local', 'dates'];
      const kinds = [...reasons, ...clocks, 'm3', 't', 'passages', 'readings', 'calculated', 'noTotals', 'rises'];
      expect([...kinds, 'statedTime', 'above', 'excluded'].filter((k) => (seen.get(k) ?? 0) < 3)).toEqual([]);
    } finally {
      close();
    }
  }, 120_000);

  it('calculates emissions as the TypeScript engine does: values, edits, checks, recipes and project files', async () => {
    const { nat, lite, both, importing, columns, decide, close } = await sideBySide();
    const load = (what: string, lines: readonly string[]) => importing(what, `${what}.csv`, `${lines.join('\n')}\n`);
    const preview = (what: string, datasetId: string, s: unknown) =>
      both(what, (e) => e.previewStep(datasetId, s as StepInput));
    const apply = (what: string, datasetId: string, s: unknown) =>
      both(what, async (e) => {
        const r = await e.awaitJob<StepResult>(await e.applyStep(datasetId, s as StepInput, 'For the statement'));
        return { ...r, audit: content(r.audit) };
      });
    const rows = (what: string, datasetId: string, stage: 'working' | 'output' = 'working') =>
      both(what, (e) => e.getRows({ datasetId, stage, offset: 0, limit: 1000 }));
    try {
      expect(await both('the list', (e) => e.listEmissionFactors())).toMatchObject({ version: '2027.1' });
      for (const e of [nat, lite]) await e.newProject({ name: 'Cargoes', profile: { ...PROFILE } });
      const ds = await load('cargoes', EMISSION_CARGOES);
      const next = await load('next', [EMISSION_CARGOES[0], ...EMISSION_CARGOES.slice(2)] as string[]);
      const schema = await lite.getSchema(ds.id);
      const id = await columns(ds.id);
      const step = cargoStep(schema);
      const some = (...outputs: string[]) => ({ columns: outputs.map((output) => ({ output, name: `N ${output}` })) });
      const totals = some('total_co2e', 'total_ch4', 'shipping_n2o');
      for (const factors of ['eu-mrv-2023', 'imo-lca-2024']) {
        for (const potentials of [
          ...['ar5-100', 'ar6-100', 'ar4-100', 'ar5-20'].map((set) => ({ set })),
          { ch4: 82.5, n2o: 273 },
          { ch4: 1, n2o: 0.5 },
        ]) {
          await preview(`${factors} ${JSON.stringify(potentials)}`, ds.id, { ...step, ...totals, factors, potentials });
        }
      }
      const applied = await apply('applied', ds.id, step);
      expect(applied.emissions).toMatchObject({ rows: 6, calculated: 3, blanks: 2, gained: { rows: 1 } });
      const voyages = await load('voyages', VOYAGE_REPORTS);
      const whole = await apply('voyages applied', voyages.id, voyageStep(await lite.getSchema(voyages.id)));
      expect(whole.emissions).toMatchObject({ rows: 3, calculated: 2, gaps: [{ reason: 'missing' }] });
      await rows('rows of voyages', voyages.id);
      for (const stage of ['working', 'output'] as const) {
        await both(`${stage} schema`, (e) => e.getSchema(ds.id, stage));
        await rows(`${stage} rows`, ds.id, stage);
      }
      await both('the log', async (e) => (await e.listAudit({ action: ['step.apply'] })).items.map(content));
      const added = (name: string) => `${id('Delivered')}~emissions___${name}`;
      const intensity = added('total_intensity');
      await both('statistics', (e) => e.getColumnStats(ds.id, intensity));
      await both('lineage', async (e) => {
        const l = await e.explainCell(ds.id, 1, intensity);
        return { ...l, history: l.history.map(({ at: _at, ...h }) => h) };
      });
      await both('checks', async (e) => (await e.awaitJob<CheckSummary>(await e.runChecks(ds.id))).issues);

      // Edited and excluded rows are read as they then stand; later steps read the new columns.
      const edit = (rowId: number, name: string, text: string): Decision => ({
        kind: 'edit_cell',
        datasetId: ds.id,
        rowId,
        columnId: id(name),
        value: { text },
        reason: 'Read from the papers of the cargo',
      });
      await decide('an edit that fills a gap', edit(2, 'Gas laden', '1302'));
      await decide('an edit that puts a factor right', edit(3, 'Plant factor', '1.09'));
      await decide('an edit that takes an energy away', edit(0, 'Delivered', ''));
      await decide('an edit that takes the mass away', edit(1, 'LNG', ''));
      await decide('an edit past the largest number', edit(4, 'Plant', '1e308'));
      await rows('rows after the edits', ds.id);
      await preview('previewed after the edits', ds.id, { ...step, ...totals });
      await decide('an exclusion', { kind: 'exclude_rows', datasetId: ds.id, rows: [0, 4], reason: 'In dispute' });
      await preview('previewed with rows excluded', ds.id, { ...step, ...totals });
      await apply('a calculation on them', ds.id, {
        kind: 'calculate',
        name: 'Half',
        expression: { op: 'divide', left: { column: intensity }, right: { value: 2 } },
      });
      await apply('a conversion of them', ds.id, {
        kind: 'convert_unit',
        columnId: intensity,
        toUnit: 'gCO2e/MJ',
        mode: 'add_column',
      });
      // A step that reads a column which another one makes: a second statement on the first one's total.
      await apply('a step on a step', ds.id, {
        kind: 'cargo_emissions',
        delivered: { energy: id('Delivered') },
        sources: [{ place: 'before_loading', gas: 'co2e', from: { column: added('total_co2e') }, data: 'secondary' }],
        columns: [{ output: 'total_intensity', name: 'Of the total' }],
      });
      await rows('rows of a step on a step', ds.id);
      await apply('a filter on them', ds.id, {
        kind: 'filter',
        predicate: { column: intensity, op: 'lt', value: 12.35 },
      });
      await rows('the rows left', ds.id, 'output');
      await both('refuses to remove the step', (e) => e.removeStep(ds.id, applied.step.id, 'Not needed'));
      await both('an export', async (e) => {
        const r = await e.awaitJob<ExportResult>(await e.exportData({ datasetId: ds.id, profile: 'csv' }));
        return { csv: readZip(r.bytes as Uint8Array).readText('data.csv'), dataset: r.manifest.dataset };
      });

      // The recipe reads the next month's cargoes the same way; its plan names what would refuse them.
      const options = { name: 'Emissions', export: null };
      const recipes = [
        await nat.saveRecipe({ datasetId: ds.id, ...options }),
        await lite.saveRecipe({ datasetId: ds.id, ...options }),
      ];
      expect({ ...recipes[0]?.recipe, savedAt: '' }).toEqual({ ...recipes[1]?.recipe, savedAt: '' });
      const file = (e: EngineClient) => {
        const r = recipes[e === lite ? 1 : 0];
        return { kind: 'bytes' as const, bytes: r?.bytes as Uint8Array, name: r?.fileName ?? '' };
      };
      const planned = (what: string, datasetId: string) =>
        both(what, async (e) => ({ ...(await e.planRecipe(datasetId, file(e))), recipe: null }));
      expect((await planned('the plan', next.id)).problems).toEqual([]);
      await both('the recipe', async (e) =>
        e.awaitJob<RecipeRun>(await e.applyRecipe(next.id, file(e), 'The next month')),
      );
      await rows('the recipe rows', next.id, 'output');
      const shares = await load(
        'shares',
        EMISSION_CARGOES.map((l) => l.replace(',1.02,1.09,', ',0.98,0.92,').replace(',1.02,0.92,', ',0.98,0.92,')),
      );
      expect((await planned('the plan of shares that are left', shares.id)).problems).toHaveLength(1);

      // Each engine opens the other's project file, with every digest matching.
      const [byNative, byLite] = [
        await nat.awaitJob<SaveResult>(await nat.saveProject()),
        await lite.awaitJob<SaveResult>(await lite.saveProject()),
      ];
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const own = await openNatively(byNative.bytes as Uint8Array);
      const theirs = await openNatively(byLite.bytes as Uint8Array);
      try {
        const report = await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes: byNative.bytes as Uint8Array, name: 'emissions.twp' }),
        );
        for (const r of [report, own.report, theirs.report]) expect(r.checks.filter((c) => !c.ok)).toEqual([]);
        for (const datasetId of [ds.id, voyages.id, next.id]) {
          const request = { datasetId, stage: 'working' as const, offset: 0, limit: 1000 };
          const want = await lite.getRows(request);
          for (const e of [opener, own.opened.client, theirs.opened.client])
            expect(await e.getRows(request)).toEqual(want);
        }
      } finally {
        stopNative(own.opened);
        stopNative(theirs.opened);
        opener.close();
      }
    } finally {
      close();
    }
  }, 120_000);

  it('refuses emissions steps as the TypeScript engine does', async () => {
    const { nat, lite, both, importing, columns, step, decide, close } = await sideBySide();
    try {
      for (const e of [nat, lite]) await e.newProject({ name: 'Refusals', profile: { ...PROFILE } });
      const ds = await importing('oddities', 'oddities.csv', `${EMISSION_ODDITIES.join('\n')}\n`);
      const schema = await lite.getSchema(ds.id);
      const id = await columns(ds.id);
      const refused = async (what: string, s: unknown) => {
        const said = await both(what, async (e) => {
          await e.awaitJob(await e.applyStep(ds.id, s as StepInput, 'Refused'));
          return 'no refusal';
        });
        expect(said, what).not.toBe('no refusal');
        await both(`${what}, previewed`, (e) => e.previewStep(ds.id, s as StepInput));
      };
      for (const r of refusedEmissionSteps(schema)) await refused(r.what, r.step);
      // What JSON can hold besides: members of other types, lists of other things, and nothing.
      const good = soundEmissionStep(schema);
      const [fuel, stage] = good.sources as [object, object];
      for (const [what, s] of [
        ['the step itself', good],
        ['no stage with a factor', { ...good, shrinkage: {} }],
      ] as const)
        expect(await both(what, (e) => e.previewStep(ds.id, s))).toMatchObject({ ok: true });
      const each = (what: string, given: unknown[], put: (v: unknown) => object): [string, unknown][] =>
        given.map((v, i) => [`${what} ${i}`, { ...good, ...put(v) }]);
      const anything = [null, true, 7, 'x', [], {}, [null], { of: 'x' }];
      const first = (change: object) => ({ sources: [{ ...fuel, ...change }, stage] });
      const second = (change: object) => ({ sources: [fuel, { ...stage, ...change }] });
      const odd: [string, unknown][] = [
        ['nothing but a kind', { kind: 'cargo_emissions' }],
        ...each(
          'delivered',
          [...anything, { energy: 5 }, { energy: id('LNG') }, { energy: id('Delivered'), mass: null }],
          (delivered) => ({ delivered }),
        ),
        ...each('loaded', [...anything, id('LNG'), id('Delivered')], (loaded) => ({ loaded })),
        ...each(
          'sources',
          [...anything, [fuel, null], [fuel, 'x'], [fuel, []], Array.from({ length: 41 }, () => fuel)],
          (sources) => ({ sources }),
        ),
        ...each('a place', [...anything, 'ship', 'shipping'], (place) => first({ place })),
        ...each('a fuel', [...anything, 'HFO', 'coal', 'lng_otto'], (of) => first({ fuel: of })),
        ...each('a gas', [...anything, 'CO2', 'sf6', 'ch4_of_co2e'], (gas) => second({ gas })),
        ...each('a fuel and a gas', ['co2', null, 7], (gas) => first({ gas })),
        ...each('the energy of a figure', [...anything, 'loaded'], (per) => second({ per })),
        ...each('the energy of a fuel', [...anything, 'leaving', 'delivered'], (per) => first({ per })),
        ...each(
          'an amount',
          [
            ...anything,
            { column: null },
            { column: 'x' },
            { column: id('Oil'), value: 5 },
            { column: id('Oil'), unit: 't' },
            { value: 5 },
            { value: '5', unit: 't' },
            { value: 5, unit: null },
            { value: 5, unit: 'x' },
            { value: 5, unit: 'kWh' },
            { value: -1e-9, unit: 't' },
            { value: 1e308, unit: 't', of: 1 },
          ],
          (from) => first({ from }),
        ),
        ...each('data', [...anything, 'Primary'], (data) => first({ data })),
        ...each('a note', [null, true, 7, [], {}, '', ' \u2003', 'x'.repeat(201)], (note) => first({ note })),
        ...each('an empty cell', [...anything, 'zero'], (blank) => first({ blank })),
        ...each('a slip', [...anything, 0, 3.1, -1, 101], (slip) => first({ slip })),
        ...each('CO₂ of a fuel', [...anything.filter((x) => x !== 7), 0, -1, 3.68, '3'], (co2) => first({ co2 })),
        ...each('a slip of a gas', [null, 3.1], (slip) => second({ slip })),
        ...each('CO₂ of a gas', [null, 2.75], (co2) => second({ co2 })),
        ...each('shrinkage', [null, true, 7, 'x', [], [null], { transmission: null }], (shrinkage) => ({ shrinkage })),
        ...each(
          'a factor',
          [...anything, { value: 0.99 }, { value: '1.08' }, { column: id('Share left') }, { column: id('Oil') }],
          (liquefaction) => ({ ...second({ place: 'transmission' }), shrinkage: { liquefaction } }),
        ),
        ...each('a table', [...anything, 'eu-mrv', 'EU-MRV-2023'], (factors) => ({ factors })),
        ...each(
          'potentials',
          [
            ...anything,
            { set: null },
            { set: 'ar7' },
            { set: 'ar5-100', ch4: 28 },
            { ch4: 28 },
            { n2o: 265 },
            { ch4: '28', n2o: 265 },
            { ch4: -0.5, n2o: 265 },
            { ch4: 28, n2o: -1 },
          ],
          (potentials) => ({ potentials }),
        ),
        ...each(
          'new columns',
          [
            ...anything,
            [{ output: 5, name: 'E' }],
            [{ output: 'total_co2e', name: null }],
            [{ output: 'total', name: 'E' }],
          ],
          (of) => ({ columns: of }),
        ),
        ['a name of other white space', { ...good, columns: [{ output: 'total_co2e', name: '\u00a0\u2003\ufeff' }] }],
        [
          'a name with an emoji twice',
          {
            ...good,
            columns: [
              { output: 'total_co2e', name: 'x😀' },
              { output: 'total_intensity', name: 'x__' },
            ],
          },
        ],
      ];
      for (const [what, s] of odd) await refused(what, s);

      // Of two reasons, the one of the most rows is named, and the first of equals.
      const several = await importing(
        'several reasons',
        'several.csv',
        'Delivered (MMBtu),Oil (t),Plant (tCO2e)\n,10,5\n100,-1,5\n0,10,5\n100,10,\n',
      );
      const of = await columns(several.id);
      const cargoes = {
        kind: 'cargo_emissions',
        delivered: { energy: of('Delivered') },
        sources: [
          { place: 'laden', fuel: 'hfo', from: { column: of('Oil') }, data: 'primary' },
          { place: 'liquefaction', gas: 'co2e', from: { column: of('Plant') }, data: 'primary' },
        ],
        factors: 'eu-mrv-2023',
        potentials: { set: 'ar5-100' },
        columns: [{ output: 'total_co2e', name: 'Emissions' }],
      };
      const exclude = (what: string, out: number[]) =>
        decide(what, { kind: 'exclude_rows', datasetId: several.id, rows: out, reason: 'Not a cargo' });
      const why = async (what: string) =>
        (await both(what, (e) => e.previewStep(several.id, cargoes as StepInput))).error?.message;
      const NONE = 'No cargo has all the values the step needs: ';
      expect(await why('two of each')).toBe(`${NONE}row 1 has no value in Delivered.`);
      await exclude('one of the missing', [0]);
      expect(await why('fewer missing')).toBe(`${NONE}row 2 has -1 in Oil, which cannot be.`);
      await exclude('one of the impossible', [1]);
      expect(await why('one of each')).toBe(`${NONE}row 4 has no value in Plant.`);
      await exclude('the last that lacks a value', [3]);
      expect(await why('an energy of nothing')).toBe(`${NONE}row 3 has 0 in Delivered, which cannot be.`);
      // An empty dataset has nothing to refuse and nothing to calculate.
      await exclude('no row left', [2]);
      expect(await both('no rows, previewed', (e) => e.previewStep(several.id, cargoes as StepInput))).toMatchObject({
        ok: true,
        emissions: { rows: 0, calculated: 0, total: null, lowest: null, highest: null, gaps: [] },
      });
      await step('no rows, applied', several.id, cargoes as StepInput);
    } finally {
      close();
    }
  }, 120_000);

  it('calculates and states the emissions of generated cargoes as the TypeScript engine does', async () => {
    const { nat, lite, both, importing, columns, step, decide, statements, stating, close } = await sideBySide();
    const seen = new Map<string, number>();
    const count = (what: string, n = 1) => seen.set(what, (seen.get(what) ?? 0) + n);
    try {
      for (const e of [nat, lite]) await e.newProject({ name: 'Generated', profile: { ...PROFILE } });
      for (let seed = 1; seed <= 150; seed++) {
        const drawn = drawnEmissions(draws(seed));
        const ds = await importing(`${seed}: import`, `emissions-${seed}.csv`, drawn.text);
        if (drawn.excluded.length > 0) {
          const reason = 'Not a cargo';
          await decide(`${seed}: exclusion`, { kind: 'exclude_rows', datasetId: ds.id, rows: drawn.excluded, reason });
          count('excluded', drawn.excluded.length);
        }
        const s = drawn.step(await columns(ds.id));
        // A project is opened by the schema, which has to take every step that an engine takes.
        expect(schemas.stepInput.parse(s)).toEqual(s);
        const { emissions, error } = await both(`${seed}: preview`, (e) => e.previewStep(ds.id, s));
        if (emissions === undefined) {
          count('refused');
          expect(error?.message, `seed ${seed}`).toMatch(/^No cargo has all the values/);
          continue;
        }
        count('calculated', emissions.calculated);
        count('blanks', emissions.blanks);
        for (const g of emissions.gaps) count(g.reason, g.rows);
        if (emissions.gained !== null) count('gained', emissions.gained.rows);
        for (const x of s.sources) {
          count(x.place);
          count('fuel' in x ? x.fuel : x.gas);
          count('column' in x.from ? 'column' : 'typed');
          if ('gas' in x && x.per !== undefined) count(x.per);
        }
        for (const c of s.columns) count(c.output);
        if (s.factors !== undefined) count(s.factors);
        if (s.potentials !== undefined) count('set' in s.potentials ? s.potentials.set : 'typed potentials');
        await step(`${seed}: apply`, ds.id, s);
        await both(`${seed}: rows`, (e) => e.getRows({ datasetId: ds.id, stage: 'working', offset: 0, limit: 1000 }));
        const { datasets } = await lite.getProject();
        const settings = {
          step: datasets.find((x) => x.id === ds.id)?.steps.at(-1)?.id,
          reporter: 'Example Terminal Ltd',
          cargo: (await columns(ds.id))('Cargo'),
          details: {},
          rows: null,
        };
        const { cargoes } = await statements(`${seed}: statements`, ds.id, settings);
        const stated = cargoes.filter((c) => c.figures !== null);
        expect(stated.length, `seed ${seed}`).toBe(emissions.calculated);
        count('stated', stated.length);
        if (seed % 10 === 0) {
          const rows = stated.slice(0, 1 + (seed % 3)).map((c) => c.row);
          const made = await stating(`${seed}: export`, ds.id, { ...settings, rows });
          expect(made.ok, `seed ${seed}`).toBe(true);
          count(rows.length === 1 ? 'one exported' : 'several exported');
        }
      }
      // The drawing reaches every place, fuel, gas and value, and every kind of row.
      const kinds = [
        ...EMISSION_PLACES,
        ...EMISSION_GASES,
        ...MARINE_FUELS,
        ...EMISSION_OUTPUTS,
        ...EMISSION_TABLES,
        ...WARMING_POTENTIAL_SETS,
        ...['typed potentials', 'column', 'typed', 'leaving', 'delivered'],
        ...['missing', 'impossible', 'calculated', 'blanks', 'gained', 'excluded'],
        ...['stated', 'one exported', 'several exported'],
      ];
      expect(kinds.filter((k) => (seen.get(k) ?? 0) < 3)).toEqual([]);
    } finally {
      close();
    }
  }, 120_000);

  it('states the emissions of cargoes as the TypeScript engine does: figures, changes, documents and refusals', async () => {
    const { nat, lite, both, importing, columns, step, decide, statements, stating, log, close } = await sideBySide();
    const load = (what: string, lines: readonly string[]) => importing(what, `${what}.csv`, `${lines.join('\n')}\n`);
    const edit = (datasetId: string, rowId: number, columnId: string, text: string, reason: string) =>
      decide(`edit ${columnId} of row ${rowId}`, {
        kind: 'edit_cell',
        datasetId,
        rowId,
        columnId,
        value: { text },
        reason,
      });
    const profiles = (what: string, datasetId: string) => both(what, (e) => e.listExportProfiles(datasetId));
    const lastStep = async (datasetId: string) => {
      const { datasets } = await lite.getProject();
      return datasets.find((d) => d.id === datasetId)?.steps.at(-1)?.id ?? 'no step';
    };
    try {
      for (const e of [nat, lite]) await e.newProject({ name: 'Cargoes', profile: { ...PROFILE } });
      const ds = await load('cargoes', STATED_CARGOES);
      const schema = await lite.getSchema(ds.id);
      const id = await columns(ds.id);
      const all = statementOf(schema);
      expect(await stating('before the step', ds.id, all)).toMatchObject({ code: 'EXPORT_REFUSED' });
      await profiles('the profiles before the step', ds.id);
      await step('the step', ds.id, cargoStep(schema));
      await profiles('the profiles after the step', ds.id);
      expect((await statements('every cargo', ds.id, all)).cargoes).toHaveLength(6);
      const lacking = (what: string, rows: number[] | null) => stating(what, ds.id, { ...all, rows });
      expect(await lacking('a cargo that lacks a value', null)).toMatchObject({ code: 'INVALID_INPUT' });
      expect(await lacking('a cargo with a value that cannot be', [5])).toMatchObject({ code: 'INVALID_INPUT' });
      expect(await stating('without settings', ds.id, undefined)).toMatchObject({ code: 'INVALID_INPUT' });

      // Values changed by hand, twice and in two columns, one of them a detail's.
      await edit(ds.id, 2, id('Vessel'), 'Example Ship Two', 'Named so in the bill of lading');
      await edit(ds.id, 2, id('Gas laden'), '1300', 'Read from the noon reports');
      await edit(ds.id, 0, id('Delivered'), '3640500', 'Certificate of quantity: “corrected”');
      await edit(ds.id, 2, id('Gas laden'), '1302', 'Added up again');
      await edit(ds.id, 1, id('Load port'), 'Puerto Ángel → Ölhafen ≥ 北', 'As the port writes it');
      const changed = await statements('with changes', ds.id, all);
      expect(changed.cargoes.map((c) => c.changes.length)).toEqual([1, 1, 2, 0, 0, 0]);
      await statements('without details', ds.id, { ...all, details: {}, rows: [4, 2] });
      const some = await stating('four cargoes', ds.id, { ...all, rows: [4, 2, 0, 1] });
      expect([some.ok, some.manifest.statement?.cargoes.length]).toEqual([true, 4]);
      const one = await stating('one cargo', ds.id, { ...all, reporter: ' Énergie & Cie (Ω) ', rows: [1] });
      expect(one.packageName).toMatch(/^Emissions statement L-102-/);
      const named = await stating(
        'a package named by hand',
        ds.id,
        { ...all, rows: [0] },
        { baseName: ' For the buyer ' },
      );
      expect(named.packageName).toMatch(/^For the buyer-/);

      // Checked, signed off and with conventions of its own.
      await both('checks', async (e) => {
        const { durationMs: _d, ...run } = await e.awaitJob<CheckSummary>(await e.runChecks(ds.id));
        return run;
      });
      for (const e of [nat, lite]) await e.setProfile({ id: 'u_rev', name: 'Reviewer', role: 'Reviewer' });
      await statements('to a reviewer', ds.id, all);
      expect(await stating('by a reviewer', ds.id, { ...all, rows: [0] })).toMatchObject({ code: 'ROLE_NOT_ALLOWED' });
      await decide('sign off', {
        kind: 'sign_off',
        datasetId: ds.id,
        status: 'changes_requested',
        reason: 'The papers of L-104 are missing',
      });
      for (const e of [nat, lite]) await e.setProfile({ ...PROFILE });
      await decide('conventions', {
        kind: 'set_conventions',
        conventions: { ...NO_CONVENTIONS, energyUnit: 'MMBtu', combustionTemperature: 15 },
        reason: 'As in the contract',
      });
      await stating('signed off', ds.id, { ...all, rows: [1, 4] });

      // Later steps change units and leave cargoes out; the figures stay those of the step.
      const convert = (name: string, toUnit: string) =>
        step(`${name} in ${toUnit}`, ds.id, { kind: 'convert_unit', columnId: id(name), toUnit, mode: 'replace' });
      await convert('Delivered', 'GJ');
      await convert('Gas laden', 'kg');
      await convert('LNG', 'kg');
      await step('a filter', ds.id, { kind: 'filter', predicate: { column: id('Cargo'), op: 'ne', value: 'L-104' } });
      await decide('an exclusion', { kind: 'exclude_rows', datasetId: ds.id, rows: [4], reason: 'In dispute' });
      const later = await statements('after later steps', ds.id, all);
      expect(later.cargoes.map((c) => [c.cargo, c.figures?.co2e])).toEqual(
        [0, 1, 2, 5].map((r) => [changed.cargoes[r]?.cargo, changed.cargoes[r]?.figures?.co2e]),
      );
      await stating('after later steps, exported', ds.id, { ...all, rows: [1, 2] });

      // Cells of every kind behind the details, and columns that steps made, of several steps each.
      const other = await load('made', [
        'Name,Energy (GJ),Loss (%),Fuel (t),Nr,Sailed,Firm,Note',
        'A,3800000,2,1500,7,2026-12-01T05:40:00+02:00,yes,\u00a0 two  words\u00a0',
        'B/1,3750000,2.5,1600,8,2026-12-02T00:00:00Z,no, ',
        'b?1,3900000,2,1400,9.5,,yes,ß → œ',
        ',3900000,2,1400,-0.25,2026-12-04T23:59:59Z,,x',
        `${'长名'.repeat(50)} (1),3900000,2,1400,1e21,2026-12-05T12:00:00Z,yes,x`,
      ]);
      const made = await columns(other.id);
      const times = (name: string, column: string, value: number) =>
        step(name, other.id, {
          kind: 'calculate',
          name,
          expression: { op: 'multiply', left: { column }, right: { value } },
        });
      await times('Delivered', made('Energy'), 0.98);
      await step('the loss in ppm', other.id, {
        kind: 'convert_unit',
        columnId: made('Loss'),
        toUnit: 'ppm',
        mode: 'replace',
      });
      await times('Burned', made('Fuel'), 0.5);
      await step('the energy in MMBtu', other.id, {
        kind: 'convert_unit',
        columnId: (await columns(other.id))('Delivered'),
        toUnit: 'MMBtu',
        mode: 'add_column',
      });
      const then = (await lite.getSchema(other.id)).columns;
      const delivered = then.find((c) => c.unit.value === 'MMBtu')?.id ?? 'none';
      await step('the emissions of them', other.id, {
        kind: 'cargo_emissions',
        delivered: { energy: delivered },
        sources: [
          {
            place: 'laden',
            fuel: 'lng_diesel_slow',
            from: { column: (await columns(other.id))('Burned') },
            data: 'primary',
            slip: 0.4,
          },
          { place: 'laden', fuel: 'mdo', from: { value: 12.5, unit: 't' }, data: 'primary', co2: 3.19 },
          {
            place: 'liquefaction',
            gas: 'co2e',
            per: 'delivered',
            from: { value: 5.5, unit: 'gCO2e/MJ' },
            data: 'secondary',
            note: 'Ökobilanz 2025 – Δ ±10 %',
          },
        ],
        factors: 'imo-lca-2024',
        potentials: { set: 'ar6-100' },
        columns: [{ output: 'total_intensity', name: 'Intensity' }],
      } as StepInput);
      const emitted = await lastStep(other.id);
      await edit(other.id, 1, made('Energy'), '3760000', 'Certificate of quantity');
      await edit(other.id, 1, made('Loss'), '3', 'Not behind the statement');
      const about = {
        step: emitted,
        reporter: 'Seller',
        cargo: made('Name'),
        details: {
          vessel: made('Note'),
          imo_number: made('Nr'),
          load_port: made('Firm'),
          loaded_on: made('Sailed'),
          delivered_on: (await columns(other.id))('Intensity'),
        },
        rows: null,
      };
      const kinds = await statements('details of every kind', other.id, about);
      expect(kinds.cargoes.map((c) => c.details.loaded_on)).toEqual([
        '2026-12-01 03:40:00 UTC',
        '2026-12-02 00:00:00 UTC',
        null,
        '2026-12-04 23:59:59 UTC',
        '2026-12-05 12:00:00 UTC',
      ]);
      expect(kinds.cargoes[3]?.gap).toEqual({ reason: 'missing', column: 'Name' });
      // B/1 and b?1 would be one file for some file systems.
      const alike = await stating('names that are alike', other.id, { ...about, rows: [4, 2, 1] });
      expect(alike.manifest.statement?.cargoes.map((c) => c.file)).toEqual([
        'Emissions statement B_1 (row 2).pdf',
        'Emissions statement b_1 (row 3).pdf',
        `Emissions statement ${'长名'.repeat(30)} (row 5).pdf`,
      ]);
      expect((await stating('a long name', other.id, { ...about, rows: [4] })).ok).toBe(true);
      expect(await stating('a cargo without a name', other.id, about)).toMatchObject({ code: 'INVALID_INPUT' });

      // Whole voyages by gas, with typed potentials and one figure for everything before the loading.
      const voyages = await load('voyages', VOYAGE_REPORTS);
      await step('the voyages', voyages.id, voyageStep(await lite.getSchema(voyages.id)));
      const voyage = {
        step: await lastStep(voyages.id),
        reporter: 'Operator',
        cargo: (await columns(voyages.id))('Voyage'),
        details: {},
        rows: null,
      };
      await statements('the voyages', voyages.id, voyage);
      expect((await stating('two voyages', voyages.id, { ...voyage, rows: [0, 1] })).ok).toBe(true);

      // Rows that are months are no cargoes, and an output without rows has none.
      await step('months', ds.id, {
        kind: 'resample',
        time: id('Loaded on'),
        interval: 'month',
        by: [],
        aggregations: [{ column: (await columns(ds.id))('Delivered'), method: 'sum' }],
        gaps: 'omit',
      });
      expect(await statements('of months', ds.id, all)).toMatchObject({ code: 'INVALID_INPUT' });
      expect(await stating('of months, exported', ds.id, all)).toMatchObject({ code: 'EXPORT_REFUSED' });
      await profiles('the profiles of months', ds.id);
      const months = await lastStep(ds.id);
      await both('without the months', async (e) => content(await e.removeStep(ds.id, months, 'Not needed')));
      await step('no rows', ds.id, { kind: 'filter', predicate: { column: id('Cargo'), op: 'eq', value: 'L-999' } });
      expect(await statements('of no rows', ds.id, all)).toMatchObject({ code: 'INVALID_INPUT' });
      expect(await stating('of no rows, exported', ds.id, all)).toMatchObject({ code: 'INVALID_INPUT' });
      // Every export is in the log of both engines; the statements on the screen are in neither.
      expect((await log()).filter((e) => e.action === 'export.create')).toHaveLength(8);
    } finally {
      close();
    }
  }, 120_000);

  it('refuses statements as the TypeScript engine does', async () => {
    const { nat, lite, importing, step, statements, stating, close } = await sideBySide();
    try {
      for (const e of [nat, lite]) await e.newProject({ name: 'Cargoes', profile: { ...PROFILE } });
      const ds = await importing('cargoes', 'cargoes.csv', `${STATED_CARGOES.join('\n')}\n`);
      const schema = await lite.getSchema(ds.id);
      const settings = statementOf(schema);
      await step('the step', ds.id, cargoStep(schema));
      await step('a filter', ds.id, {
        kind: 'filter',
        predicate: { column: settings.cargo, op: 'ne', value: 'L-104' },
      });
      for (const r of refusedStatements(schema)) {
        const said = { code: r.code ?? 'INVALID_INPUT', message: r.message, fix: r.fix };
        const asked = { ...settings, ...r.settings };
        expect(await statements(r.what, ds.id, asked), r.what).toMatchObject(said);
        expect(await stating(`${r.what}, exported`, ds.id, asked), r.what).toMatchObject(said);
      }
      for (const [what, asked] of [
        ['nothing', undefined],
        ['null', null],
        ['a text', 's1'],
        ['a list', [settings]],
        ['no rows member', { ...settings, rows: undefined }],
        ['a detail of an empty ID', { ...settings, details: { vessel: '' } }],
        ['a detail twice as a list', { ...settings, details: [] }],
        ['rows of text', { ...settings, rows: ['0'] }],
        ['rows past the safe numbers', { ...settings, rows: [2 ** 53] }],
        ['the last safe row', { ...settings, rows: [2 ** 53 - 1] }],
        ['a step of a number', { ...settings, step: 1 }],
        ['a step of no name', { ...settings, step: '' }],
      ] as const) {
        expect(await statements(what, ds.id, asked), what).toMatchObject({ code: expect.any(String) });
        if (asked != null) {
          expect(await stating(`${what}, exported`, ds.id, asked), what).toMatchObject({ code: expect.any(String) });
        }
      }
      expect(await statements('a dataset that is not there', 'd9', settings)).toMatchObject({ code: 'NOT_FOUND' });
    } finally {
      close();
    }
  }, 120_000);

  it('says where a difference comes from as the TypeScript engine does', async () => {
    const { nat, lite, both, importing, columns, step, decide, close } = await sideBySide();
    const comparing = (what: string, req: unknown) =>
      both(what, async (e) => e.awaitJob<Comparison>(await e.compareDatasets(req as CompareRequest)));
    const working = (ds: DatasetSummary) => ({ datasetId: ds.id, stage: 'working' as const });
    try {
      for (const e of [nat, lite]) await e.newProject({ name: 'Ship and shore', profile: { ...PROFILE } });
      const ship = await importing('the ship', 'ship.csv', `${SHIP_CARGOES.join('\n')}\n`);
      const shore = await importing('the shore', 'shore.csv', `${SHORE_CARGOES.join('\n')}\n`);
      const cargoes = cargoRequest(working(ship), working(shore));
      const r = await comparing('the energy of each cargo', cargoes);
      expect(r.split?.all).toMatchObject({ rows: 3, lacking: 2 });
      expect(r.differences.filter((d) => d.split !== null)).toHaveLength(2);
      const values = cargoes.values ?? [];
      await comparing('the sides exchanged', {
        left: cargoes.right,
        right: cargoes.left,
        key: [{ left: 'Cargo number', right: 'Cargo' }],
        values: values.map((v) => ({ ...v, left: v.right, right: v.left })),
        split: { of: 3, by: [2, 0, 1] },
      });
      await comparing('by position', { ...cargoes, key: [] });
      await comparing('a side against itself', {
        ...cargoes,
        right: cargoes.left,
        key: ['Cargo'],
        values: values.map((v) => ({ ...v, right: v.left })),
      });
      const meters = await importing('two meters', 'meters.csv', `${meterLines(2).join('\n')}\n`);
      const others = await importing('the meters again', 'others.csv', `${meterLines(0).join('\n')}\n`);
      const alike = await comparing('one mass flow by two volumes', meterRequest(working(meters), working(others)));
      expect(alike.summary.at(-1)).toMatch(/the parts cancel\.$/);
      const odd = await importing('a volume by its rate and its hours', 'odd.csv', `${SPLIT_ODDITIES.join('\n')}\n`);
      await comparing('two factors that differ in nothing', {
        left: working(odd),
        right: working(odd),
        key: ['Row'],
        values: ['Hours', 'Volume', 'Rate'].map((n) => ({ left: n, right: n, tolerance: { amount: 0 } })),
        split: { of: 1, by: [2, 0] },
      });
      for (const c of refusedSplits(cargoes, working(odd))) {
        const said = await comparing(`refuses ${c.what}`, c.request);
        expect(said, c.what).toMatchObject({ message: c.message, fix: c.fix });
      }

      // Energies and calorific values at the reference temperature of a step, of a contract or of the project.
      const analyses = (methane: number) =>
        [
          'Day,Methane (mol%),Ethane (mol%),Gas (Sm3),Energy (GJ),Power (MWh)',
          `2026-06-01,${methane},${100 - methane},1000,38.2,3`,
          `2026-06-02,${methane - 1},${101 - methane},1000,38.4,4`,
          '',
        ].join('\n');
      const mine = await importing('one analysis', 'mine.csv', analyses(95));
      const theirs = await importing('another', 'theirs.csv', analyses(94.9));
      const pairs = (...names: string[]) =>
        names.map((n) => {
          const [left = n, right = n] = n.split(' = ');
          return { left, right, tolerance: { percent: 1 } };
        });
      const sides = { left: working(mine), right: working(theirs), key: [] };
      const same = { ...sides, right: sides.left };
      await comparing('energies that may be electricity', { ...sides, values: pairs('Energy', 'Power', 'Gas') });
      const gas = async (ds: DatasetSummary, combustionTemperature: number) => {
        const id = await columns(ds.id);
        await step(`a calorific value at ${combustionTemperature}`, ds.id, {
          kind: 'gas_properties',
          components: [
            { component: 'methane', column: id('Methane') },
            { component: 'ethane', column: id('Ethane') },
          ],
          tolerance: 0.5,
          combustionTemperature,
          meteringTemperature: 15,
          columns: [{ property: 'gross_volume', name: 'GCV' }],
        });
      };
      await gas(mine, 25);
      await comparing('one at its step’s temperature', { ...same, values: pairs('Energy', 'GCV', 'Gas') });
      await gas(theirs, 15.55);
      const refusedAt = async (what: string, request: unknown, sides: string) => {
        expect(await comparing(what, request), what).toMatchObject({
          message: expect.stringContaining(`at a combustion reference temperature of ${sides}`),
        });
      };
      const apart = '25 °C on the left and of 15.55 °C (60 °F) on the right';
      await refusedAt('two temperatures', { ...sides, values: pairs('Gas', 'GCV') }, apart);
      const id = await columns(mine.id);
      await step('one converted', mine.id, {
        kind: 'convert_unit',
        columnId: id('GCV'),
        toUnit: 'kWh/Sm3',
        mode: 'replace',
      });
      const converted = (await lite.getSchema(mine.id)).columns.find((c) => c.unit.value === 'kWh/Sm3');
      const inKWh = `${converted?.name} = GCV`;
      await refusedAt('a converted column', { ...sides, values: pairs(inKWh) }, apart);
      await step('by month', mine.id, {
        kind: 'resample',
        time: id('Day'),
        interval: 'month',
        by: [],
        aggregations: [
          { column: converted?.id ?? '', method: 'mean' },
          { column: id('Energy'), method: 'sum' },
        ],
        gaps: 'mark',
      });
      const monthly = { datasetId: mine.id, stage: 'output' as const };
      const months = pairs('Energy (sum) = Energy', `${converted?.name} (mean) = GCV`);
      await refusedAt('a resampled column', { ...sides, left: monthly, values: months }, apart);
      await comparing('an output against its rows', {
        ...sides,
        left: monthly,
        right: working(mine),
        values: pairs('Energy (sum) = Energy', `${converted?.name} (mean) = ${converted?.name}`),
      });

      const conventions = (combustionTemperature: number) => ({ ...NO_CONVENTIONS, combustionTemperature });
      const stated = await importing(
        'stated values',
        'stated.csv',
        'Day,Heat (kWh/Sm3)\n2026-06-01,10.7\n2026-06-02,10.6\n',
      );
      await comparing('stated on neither side', {
        left: working(stated),
        right: working(stated),
        key: ['Day'],
        values: pairs('Heat'),
      });
      const known = {
        left: working(mine),
        right: working(stated),
        key: ['Day'],
        values: pairs(`${converted?.name} = Heat`),
      };
      await comparing('stated on the left', known);
      const back = { left: known.right, right: known.left, key: ['Day'], values: pairs(`Heat = ${converted?.name}`) };
      await comparing('stated on the right', back);
      await decide('a contract at 25 °C', {
        kind: 'set_contract',
        name: 'Sales, 25 °C',
        conventions: conventions(25),
        reason: 'Signed',
      });
      await decide('its gas', {
        kind: 'assign_contract',
        datasetId: stated.id,
        contract: 'Sales, 25 °C',
        reason: 'Its',
      });
      await comparing('stated on both sides', back);
      await decide('another contract', {
        kind: 'set_contract',
        name: 'Transport',
        conventions: conventions(0),
        reason: 'Signed',
      });
      await decide('under it', { kind: 'assign_contract', datasetId: stated.id, contract: 'Transport', reason: 'Its' });
      await refusedAt('two contracts', back, '0 °C on the left and of 25 °C on the right');
      const day = (await columns(stated.id))('Day');
      const from = await columns(theirs.id);
      await step('a joined column', stated.id, {
        kind: 'join',
        datasetId: theirs.id,
        keys: [{ left: day, right: from('Day') }],
        columns: [{ column: from('GCV'), name: 'Theirs' }],
      });
      const joined = { left: working(stated), right: working(stated), key: ['Day'], values: pairs('Heat', 'Theirs') };
      expect((await comparing('a joined column', joined)).summary.at(-1)).toMatch(/^Theirs: neither side states/);
    } finally {
      close();
    }
  }, 120_000);

  it('splits the differences of generated values as the TypeScript engine does', async () => {
    const { nat, lite, both, importing, close } = await sideBySide();
    const seen = new Map<string, number>();
    const count = (what: string) => seen.set(what, (seen.get(what) ?? 0) + 1);
    try {
      for (const e of [nat, lite]) await e.newProject({ name: 'Generated', profile: { ...PROFILE } });
      const units = await lite.listUnits();
      for (let seed = 1; seed <= 150; seed++) {
        const drawn = drawnSplit(draws(seed), units);
        const [left, right] = [
          await importing(`${seed}: left`, `left-${seed}.csv`, drawn.left),
          await importing(`${seed}: right`, `right-${seed}.csv`, drawn.right),
        ].map((ds) => ({ datasetId: ds.id, stage: 'working' as const }));
        const request = drawn.request(left as CompareSide, right as CompareSide);
        const r = await both(`${seed}: split`, async (e) => e.awaitJob<Comparison>(await e.compareDatasets(request)));
        if (r.split === undefined) count('refused');
        else {
          count(`${r.split?.by.length} factors`);
          if ((r.split?.all.lacking ?? 0) > 0) count('lacking');
          if (r.split?.all.rows === 0) count('none split');
          if (JSON.stringify(r.split?.all.parts).includes('null')) count('too large');
          if (r.differences.some((d) => d.split !== null)) count('listed');
        }
      }
      // The drawing reaches every kind of split.
      const kinds = ['2 factors', '3 factors', '4 factors', 'lacking', 'too large', 'listed', 'refused'];
      expect(kinds.filter((k) => (seen.get(k) ?? 0) < 3)).toEqual([]);
    } finally {
      close();
    }
  }, 120_000);

  it('resamples time series as the TypeScript engine does: outputs, exports, comparisons, recipes, project files and refusals', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    // A step's result carries its entry, whose time is each engine's clock's; the rest does not.
    const apply =
      (datasetId: string, s: unknown, reason = 'Monthly report') =>
      async (e: EngineClient) => {
        const r = await e.awaitJob<StepResult>(await e.applyStep(datasetId, s as StepInput, reason));
        return {
          step: r.step,
          description: r.description,
          descriptionText: r.descriptionText,
          outputRows: r.outputRows,
        };
      };
    const output = (datasetId: string) => async (e: EngineClient) => {
      const rows: RowWindow['rows'] = [];
      for (let offset = 0; ; offset += 1000) {
        const w = await e.getRows({ datasetId, stage: 'output', offset, limit: 1000 });
        rows.push(...w.rows);
        if (offset + 1000 >= w.totalRows) return { columns: w.columns, totalRows: w.totalRows, rows };
      }
    };
    const exported = (datasetId: string) => async (e: EngineClient) => {
      const r = await e.awaitJob<ExportResult>(await e.exportData({ datasetId, profile: 'csv' }));
      return {
        csv: readZip(r.bytes as Uint8Array).readText('data.csv'),
        dataset: r.manifest.dataset,
        steps: r.manifest.steps,
      };
    };
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Resample', profile: { ...PROFILE } });
      const golden = { kind: 'path' as const, path: fixturePath('csv_well_daily_golden.csv') };
      const [ds] = await both('import', async (e) => e.awaitJob<DatasetSummary>(await e.importFile(golden)));
      const [fresh] = await both('second import', async (e) => e.awaitJob<DatasetSummary>(await e.importFile(golden)));
      const schema = await lite.getSchema(ds.id);
      const col = (name: string) => schema.columns.find((c) => c.name === name)?.id ?? '';
      // An edit, a conversion and a filter first: the resample reads the output they make.
      await both('an edit', async (e) =>
        (
          await e.decide({
            kind: 'edit_cell',
            datasetId: ds.id,
            rowId: 4,
            columnId: col('Pressure'),
            value: { text: '1999.5' },
            reason: 'Gauge re-read',
          })
        ).map(content),
      );
      await both(
        'a conversion',
        apply(ds.id, { kind: 'convert_unit', columnId: col('Oil'), toUnit: 'm3/d', mode: 'add_column' }, 'Metric'),
      );
      await both(
        'a filter',
        apply(
          ds.id,
          {
            kind: 'filter',
            predicate: {
              not: {
                column: col('date'),
                op: 'between',
                low: { datetime: '2025-12-08T00:00:00.000Z' },
                high: { datetime: '2025-12-21T23:59:59.999Z' },
              },
            },
          },
          'Logger offline for two weeks',
        ),
      );
      const weekly = {
        kind: 'resample',
        time: col('date'),
        interval: 'week',
        by: [col('well_id')],
        aggregations: [
          { column: col('Oil'), method: 'mean' },
          { column: `${col('Oil')}~m3_d`, method: 'mean' },
          { column: col('Pressure'), method: 'max' },
          { column: col('Pressure'), method: 'sum' },
          { column: col('Temperature'), method: 'first' },
          { column: col('Temperature'), method: 'last' },
          { column: col('date'), method: 'min' },
          { column: col('well_id'), method: 'count' },
        ],
        gaps: 'mark',
      };
      await both('preview', (e) => e.previewStep(ds.id, weekly as StepInput));
      const [applied] = await both('apply', apply(ds.id, weekly));
      await both('schema', (e) => e.getSchema(ds.id, 'output'));
      const [rows] = await both('rows', output(ds.id));
      expect(rows.rows.some((r) => r.cells.at(-1) === true)).toBe(true);
      await both('a window of some columns', (e) =>
        e.getRows({
          datasetId: ds.id,
          stage: 'output',
          offset: 2,
          limit: 3,
          columns: [`${col('date')}~agg-period`, `${col('Pressure')}~agg-sum`],
        }),
      );
      await both('the working rows are as they were', (e) =>
        e.getRows({ datasetId: ds.id, stage: 'working', offset: 0, limit: 6 }),
      );
      await both('summary', async (e) =>
        (await e.getProject()).datasets.map((d) => [d.id, d.rowCount, d.outputRowCount, d.columnCount]),
      );
      await both('no places', (e) => e.getPlaces({ datasetId: ds.id, stage: 'output' }));
      await both('export profiles', (e) => e.listExportProfiles(ds.id));
      await both('export', exported(ds.id));
      await both('working against output', async (e) =>
        e.awaitJob<Comparison>(
          await e.compareDatasets({
            left: { datasetId: ds.id, stage: 'working' },
            right: { datasetId: ds.id, stage: 'output' },
            key: [],
          }),
        ),
      );
      await both('output against output by key', async (e) =>
        e.awaitJob<Comparison>(
          await e.compareDatasets({
            left: { datasetId: ds.id, stage: 'output' },
            right: { datasetId: ds.id, stage: 'output' },
            key: ['well_id', 'Period'],
          }),
        ),
      );

      // A resample is the last step; the recipe that holds one runs on new data and fits nowhere
      // that is already resampled.
      const filter = { kind: 'filter', predicate: { column: col('well_id'), op: 'eq', value: 'NS-A01' } };
      await both('refuses a step after it', (e) => e.applyStep(ds.id, filter as StepInput, 'One well'));
      await both('previews no step after it', (e) => e.previewStep(ds.id, filter as StepInput));
      const options = { name: 'Weekly wells', export: null };
      const [a, b] = [
        await nat.client.saveRecipe({ datasetId: ds.id, ...options }),
        await lite.saveRecipe({ datasetId: ds.id, ...options }),
      ];
      expect({ ...a.recipe, savedAt: '' }).toEqual({ ...b.recipe, savedAt: '' });
      const file = (r: { bytes: Uint8Array; fileName: string }) => ({
        kind: 'bytes' as const,
        bytes: r.bytes,
        name: r.fileName,
      });
      const plan = async (datasetId: string) => {
        const [x, y] = [await nat.client.planRecipe(datasetId, file(a)), await lite.planRecipe(datasetId, file(b))];
        expect({ ...x, recipe: null }).toEqual({ ...y, recipe: null });
        return x;
      };
      expect((await plan(fresh.id)).fits).toBe(true);
      expect((await plan(ds.id)).problems).toEqual([
        `Step 1 cannot be applied: The output is resampled by step ${applied.step.id}, which is the last step.`,
      ]);
      const [x, y] = [
        await nat.client.awaitJob<RecipeRun>(await nat.client.applyRecipe(fresh.id, file(a), 'Weekly figures')),
        await lite.awaitJob<RecipeRun>(await lite.applyRecipe(fresh.id, file(b), 'Weekly figures')),
      ];
      expect(x).toEqual(y);
      await both('the recipe output', output(fresh.id));

      // The TypeScript engine opens the native engine's project file, the resampled output's digest
      // matching, and so does the native engine.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      // Saving is recorded, so the TypeScript engine saves too and the logs stay alike.
      await lite.awaitJob<SaveResult>(await lite.saveProject());
      const bytes = saved.bytes as Uint8Array;
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const { report, opened } = await openNatively(bytes);
      try {
        const theirs = await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
        );
        expect(theirs.checks.filter((c) => !c.ok)).toEqual([]);
        expect(report.checks.filter((c) => !c.ok)).toEqual([]);
        expect(await output(ds.id)(opened.client)).toEqual(await output(ds.id)(opener));
      } finally {
        stopNative(opened);
        opener.close();
      }

      // Removing the resample gives the output back.
      await both('remove', async (e) => content(await e.removeStep(ds.id, applied.step.id, 'Daily again')));
      await both('daily schema', (e) => e.getSchema(ds.id, 'output'));
      await both('daily rows', (e) => e.getRows({ datasetId: ds.id, stage: 'output', offset: 0, limit: 5 }));

      // Every other interval, a resample of everything, and every refusal alike.
      for (const interval of ['hour', 'day', 'month', 'quarter', 'year']) {
        await both(`preview by ${interval}`, (e) =>
          e.previewStep(ds.id, { ...weekly, interval, gaps: 'omit' } as StepInput),
        );
      }
      await both('preview of one series', (e) => e.previewStep(ds.id, { ...weekly, by: [] } as StepInput));
      const cases: unknown[] = [
        { ...weekly, time: col('well_id') },
        { ...weekly, time: 'c99' },
        { ...weekly, time: 7 },
        { ...weekly, interval: 'fortnight' },
        { ...weekly, interval: undefined },
        { ...weekly, by: col('well_id') },
        { ...weekly, by: [col('date')] },
        { ...weekly, by: [col('well_id'), col('well_id')] },
        { ...weekly, by: ['c99'] },
        { ...weekly, aggregations: 'all' },
        { ...weekly, aggregations: [] },
        { ...weekly, aggregations: [{ column: col('Gas'), method: 'median' }] },
        { ...weekly, aggregations: [null] },
        { ...weekly, aggregations: [{ column: 3, method: 'count' }] },
        { ...weekly, aggregations: [{ column: col('well_id'), method: 'mean' }] },
        { ...weekly, aggregations: [{ column: col('well_id'), method: 'min' }] },
        { ...weekly, aggregations: [{ column: col('Oil'), method: 'sum' }] },
        {
          ...weekly,
          aggregations: [
            { column: col('Gas'), method: 'last' },
            { column: col('Gas'), method: 'last' },
          ],
        },
        { ...weekly, gaps: 'fill' },
        { ...weekly, gaps: null },
      ];
      for (const s of cases) {
        await both(`refuses ${JSON.stringify(s)}`, (e) => e.applyStep(ds.id, s as StepInput, 'Monthly report'));
        await both(`previews no ${JSON.stringify(s)}`, (e) => e.previewStep(ds.id, s as StepInput));
      }
      // A time far from the others: by the hour, the empty hours between would be too many rows.
      await both('a date far back', async (e) =>
        (
          await e.decide({
            kind: 'edit_cell',
            datasetId: fresh.id,
            rowId: 0,
            columnId: col('date'),
            value: { text: '1890-01-01T06:00:00' },
            reason: 'Typed by hand',
          })
        ).map(content),
      );
      await both('removes the recipe resample', async (e) => {
        const last = (await e.getProject()).datasets.find((d) => d.id === fresh.id)?.steps.at(-1);
        return content(await e.removeStep(fresh.id, last?.id ?? '', 'Hourly instead'));
      });
      const hourly = { ...weekly, interval: 'hour', aggregations: [{ column: col('Gas'), method: 'mean' }] };
      await both('previews too many hours', (e) => e.previewStep(fresh.id, hourly as StepInput));
      await both('refuses too many hours', (e) => e.applyStep(fresh.id, hourly as StepInput, 'Hourly'));
      await both('previews the hours there are', (e) =>
        e.previewStep(fresh.id, { ...hourly, gaps: 'omit' } as StepInput),
      );
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 180_000);

  it('counts production days as the TypeScript engine does: zones, day starts, periods, edits, recipes, project files and refusals', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const apply =
      (datasetId: string, s: unknown, reason = 'Daily report') =>
      async (e: EngineClient) => {
        const r = await e.awaitJob<StepResult>(await e.applyStep(datasetId, s as StepInput, reason));
        return {
          step: r.step,
          description: r.description,
          descriptionText: r.descriptionText,
          outputRows: r.outputRows,
        };
      };
    const output = (datasetId: string) => async (e: EngineClient) => {
      const rows: RowWindow['rows'] = [];
      for (let offset = 0; ; offset += 1000) {
        const w = await e.getRows({ datasetId, stage: 'output', offset, limit: 1000 });
        rows.push(...w.rows);
        if (offset + 1000 >= w.totalRows) return { columns: w.columns, totalRows: w.totalRows, rows };
      }
    };
    const load = (lines: string[], name: string) => async (e: EngineClient) =>
      e.awaitJob<DatasetSummary>(
        await e.importFile({ kind: 'bytes', bytes: new TextEncoder().encode(`${lines.join('\n')}\n`), name }),
      );
    const edit = (datasetId: string, rowId: number, columnId: string, text: string) => async (e: EngineClient) =>
      (await e.decide({ kind: 'edit_cell', datasetId, rowId, columnId, value: { text }, reason: 'Meter record' })).map(
        content,
      );
    // Two gas meters read every 7 h 13 min through both of 2026's changes of London's clocks and
    // the turn of the year: their production days have 23, 24 and 25 hours.
    const meters = ['Meter,Time,Gas'];
    let n = 0;
    for (const [from, to] of [
      ['2026-03-26T00:00:00Z', '2026-04-02T00:00:00Z'],
      ['2026-10-21T00:00:00Z', '2026-11-03T00:00:00Z'],
      ['2026-12-28T00:00:00Z', '2027-01-04T00:00:00Z'],
    ] as const) {
      for (let t = Date.parse(from); t < Date.parse(to); t += 7 * 3_600_000 + 13 * 60_000) {
        meters.push(`M-${(n % 2) + 1},${new Date(t).toISOString().replace('.000Z', 'Z')},${(n * 37) % 101}.${n % 10}`);
        n++;
      }
    }
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Production days', profile: { ...PROFILE } });
      const [ds] = await both('import', load(meters, 'meters.csv'));
      const [fresh] = await both('second import', load(meters, 'next.csv'));
      const schema = await lite.getSchema(ds.id);
      const col = (name: string) => schema.columns.find((c) => c.name === name)?.id ?? '';
      const [meter, time, gas] = [col('Meter'), col('Time'), col('Gas')];
      const step = (more: Record<string, unknown>) => ({
        kind: 'resample',
        time,
        interval: 'day',
        ...more,
        by: [meter],
        aggregations: [
          { column: gas, method: 'sum' },
          { column: gas, method: 'first' },
          { column: time, method: 'last' },
        ],
        gaps: 'mark',
      });
      // Zones with daylight saving, half-hour and two-hour changes, other names, fixed offsets and
      // UTC; day starts across the day; every interval of a day or longer.
      const ways: Record<string, unknown>[] = [
        { zone: 'Europe/London', dayStart: 6 },
        { zone: 'Europe/London', dayStart: 1 },
        { zone: 'Europe/London', dayStart: 0 },
        { zone: 'Europe/London' },
        { zone: 'Europe/Jersey', dayStart: 5 },
        { zone: 'Europe/Brussels', dayStart: 6 },
        { zone: 'America/Chicago', dayStart: 9 },
        { zone: 'US/Central', dayStart: 9 },
        { zone: 'Antarctica/Troll', dayStart: 2 },
        { zone: 'Australia/Lord_Howe', dayStart: 2 },
        { zone: 'Asia/Kolkata', dayStart: 6 },
        { zone: 'Pacific/Kiritimati', dayStart: 23 },
        { zone: 'UTC+05:45', dayStart: 6 },
        { zone: 'UTC-03:30', dayStart: 0 },
        { zone: 'UTC+00:00' },
        { dayStart: 6 },
        { dayStart: 0 },
        {},
      ];
      for (const way of ways) {
        for (const interval of ['day', 'week', 'month', 'quarter', 'year']) {
          const [p] = await both(`preview ${JSON.stringify(way)} by ${interval}`, (e) =>
            e.previewStep(ds.id, { ...step(way), interval } as StepInput),
          );
          expect(p.ok, `${JSON.stringify(way)} by ${interval}`).toBe(true);
        }
        await both(`preview ${JSON.stringify(way)} with empty days left out`, (e) =>
          e.previewStep(ds.id, { ...step(way), gaps: 'omit' } as StepInput),
        );
      }
      const production = step({ zone: 'Europe/London', dayStart: 6 });
      const [applied] = await both('apply', apply(ds.id, production));
      expect(applied.description).toBe(
        'Resample by day per Meter: Gas (sum), Gas (first), Time (last); empty days marked; days start at 06:00 in Europe/London',
      );
      await both('schema', (e) => e.getSchema(ds.id, 'output'));
      const [days] = await both('rows', output(ds.id));
      expect(days.totalRows).toBe(applied.outputRows);
      expect(days.rows.some((r) => r.cells.at(-1) === true)).toBe(true);
      await both('the entry', async (e) =>
        content((await e.listAudit({ action: ['step.apply'], order: 'desc', limit: 1 })).items[0] as AuditEntry),
      );
      await both('summary', async (e) =>
        (await e.getProject()).datasets.map((d) => [d.id, d.rowCount, d.outputRowCount, d.steps]),
      );
      await both('export', async (e) => {
        const r = await e.awaitJob<ExportResult>(await e.exportData({ datasetId: ds.id, profile: 'csv' }));
        return { csv: readZip(r.bytes as Uint8Array).readText('data.csv'), steps: r.manifest.steps };
      });

      // The recipe repeats the days on new data.
      const options = { name: 'Production days', export: null };
      const [a, b] = [
        await nat.client.saveRecipe({ datasetId: ds.id, ...options }),
        await lite.saveRecipe({ datasetId: ds.id, ...options }),
      ];
      expect({ ...a.recipe, savedAt: '' }).toEqual({ ...b.recipe, savedAt: '' });
      const file = (r: { bytes: Uint8Array; fileName: string }) => ({
        kind: 'bytes' as const,
        bytes: r.bytes,
        name: r.fileName,
      });
      const [px, py] = [await nat.client.planRecipe(fresh.id, file(a)), await lite.planRecipe(fresh.id, file(b))];
      expect({ ...px, recipe: null }).toEqual({ ...py, recipe: null });
      expect(px.fits).toBe(true);
      const [rx, ry] = [
        await nat.client.awaitJob<RecipeRun>(await nat.client.applyRecipe(fresh.id, file(a), 'Daily figures')),
        await lite.awaitJob<RecipeRun>(await lite.applyRecipe(fresh.id, file(b), 'Daily figures')),
      ];
      expect(rx).toEqual(ry);
      await both('the recipe output', output(fresh.id));

      // Each engine opens the other's project file, the days alike.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      await lite.awaitJob<SaveResult>(await lite.saveProject());
      const bytes = saved.bytes as Uint8Array;
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const { report, opened } = await openNatively(bytes);
      try {
        const theirs = await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
        );
        expect(theirs.checks.filter((c) => !c.ok)).toEqual([]);
        expect(report.checks.filter((c) => !c.ok)).toEqual([]);
        expect(await output(ds.id)(opened.client)).toEqual(await output(ds.id)(opener));
      } finally {
        stopNative(opened);
        opener.close();
      }

      // A time an edit puts outside the registry's years is left out; a new step is refused for it.
      await both('a time from 1969', edit(ds.id, 3, time, '1969-12-31T23:00:00Z'));
      await both('rows without it', output(ds.id));
      await both('remove', async (e) => content(await e.removeStep(ds.id, applied.step.id, 'Other days')));
      const [old] = await both('refuses the time from 1969', (e) =>
        e.applyStep(ds.id, production as StepInput, 'Daily report'),
      );
      expect(old).toMatchObject({
        code: 'INVALID_INPUT',
        message:
          'Time holds times outside the years the time-zone registry holds for Europe/London, 1970 to 2037 in UTC: 1 in all, the first 1969-12-31 23:00:00 UTC on row 4.',
      });
      await both('previews no days for it', (e) => e.previewStep(ds.id, production as StepInput));
      await both('a fixed offset holds for it', (e) =>
        e.previewStep(ds.id, step({ zone: 'UTC+01:00', dayStart: 6 }) as StepInput),
      );
      await both('UTC holds for it', (e) => e.previewStep(ds.id, step({ dayStart: 6 }) as StepInput));

      // Local times read first, then counted in days of the zone they were kept in.
      const kept = [
        'Meter,Time,Gas',
        'M-1,2026-10-24 23:30:00,1',
        'M-1,2026-10-25 00:30:00,2',
        'M-1,2026-10-25 01:30:00,4',
        'M-1,2026-10-25 01:15:00,8',
        'M-1,2026-10-25 01:45:00,16',
        'M-1,2026-10-25 06:30:00,32',
      ];
      const [local] = await both('import local times', load(kept, 'kept.csv'));
      const localTime = (await lite.getSchema(local.id)).columns.find((c) => c.name === 'Time')?.id ?? '';
      const localGas = (await lite.getSchema(local.id)).columns.find((c) => c.name === 'Gas')?.id ?? '';
      await both(
        'read local times',
        apply(local.id, { kind: 'local_time', columnId: localTime, zone: 'Europe/London', by: [] }, 'Kept in London'),
      );
      const afterReading = {
        kind: 'resample',
        time: `${localTime}~utc`,
        interval: 'day',
        zone: 'Europe/London',
        dayStart: 1,
        by: [],
        aggregations: [{ column: localGas, method: 'sum' }],
        gaps: 'mark',
      };
      await both('preview days of the instants', (e) => e.previewStep(local.id, afterReading as StepInput));
      await both('apply days of the instants', apply(local.id, afterReading));
      const [instants] = await both('days of the instants', output(local.id));
      // 23:30 and 00:30 BST are in the day of 24 October; from 01:00 BST on, through the hour the
      // clocks repeated, the day of the 25th.
      expect(instants.rows.map((r) => r.cells)).toEqual([
        [{ date: '2026-10-24' }, 3, 2, false],
        [{ date: '2026-10-25' }, 60, 4, false],
      ]);

      // Every refusal alike.
      const [dated] = await both('import dates', load(['Day,Gas', '2026-10-24,5', '2026-10-25,6'], 'days.csv'));
      const daySchema = await lite.getSchema(dated.id);
      const dayCol = (name: string) => daySchema.columns.find((c) => c.name === name)?.id ?? '';
      const base = step({ zone: 'Europe/London', dayStart: 6 });
      const cases: [string, unknown][] = [
        [fresh.id, { ...base, interval: 'hour' }],
        [fresh.id, { ...base, interval: 'hour', zone: undefined }],
        [fresh.id, { ...base, interval: 'hour', dayStart: undefined }],
        [fresh.id, { ...base, zone: 'Europe/Londres' }],
        [fresh.id, { ...base, zone: 'UTC+5:30' }],
        [fresh.id, { ...base, zone: 'UTC-00:00' }],
        [fresh.id, { ...base, zone: '' }],
        [fresh.id, { ...base, zone: 5 }],
        [fresh.id, { ...base, zone: null }],
        [fresh.id, { ...base, zone: true }],
        [fresh.id, { ...base, zone: ['Europe/London'] }],
        [fresh.id, { ...base, zone: { id: 'Europe/London' } }],
        [fresh.id, { ...base, dayStart: 24 }],
        [fresh.id, { ...base, dayStart: -1 }],
        [fresh.id, { ...base, dayStart: 6.5 }],
        [fresh.id, { ...base, dayStart: '6' }],
        [fresh.id, { ...base, dayStart: null }],
        [fresh.id, { ...base, dayStart: true }],
        [fresh.id, { ...base, dayStart: [6] }],
        [fresh.id, { ...base, zone: 'Europe/Londres', dayStart: 24 }],
        [fresh.id, { ...base, interval: 'fortnight' }],
        [dated.id, { ...base, time: dayCol('Day'), by: [], aggregations: [{ column: dayCol('Gas'), method: 'sum' }] }],
        [
          dated.id,
          {
            ...base,
            time: dayCol('Day'),
            zone: undefined,
            by: [],
            aggregations: [{ column: dayCol('Gas'), method: 'sum' }],
          },
        ],
        [
          dated.id,
          {
            ...base,
            time: dayCol('Day'),
            interval: 'hour',
            by: [],
            aggregations: [{ column: dayCol('Gas'), method: 'sum' }],
          },
        ],
      ];
      for (const [datasetId, s] of cases) {
        const [refused] = await both(`refuses ${JSON.stringify(s)}`, (e) =>
          e.applyStep(datasetId, s as StepInput, 'Daily report'),
        );
        expect(refused, JSON.stringify(s)).toMatchObject({ code: 'INVALID_INPUT' });
        await both(`previews no ${JSON.stringify(s)}`, (e) => e.previewStep(datasetId, s as StepInput));
      }
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 180_000);

  it('weighs values by time as the TypeScript engine does: means, totals, hours, lines, zones, edits, recipes, project files and refusals', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const apply =
      (datasetId: string, s: unknown, reason = 'Daily report') =>
      async (e: EngineClient) => {
        const r = await e.awaitJob<StepResult>(await e.applyStep(datasetId, s as StepInput, reason));
        return {
          step: r.step,
          description: r.description,
          descriptionText: r.descriptionText,
          outputRows: r.outputRows,
        };
      };
    const output = (datasetId: string) => async (e: EngineClient) => {
      const rows: RowWindow['rows'] = [];
      for (let offset = 0; ; offset += 1000) {
        const w = await e.getRows({ datasetId, stage: 'output', offset, limit: 1000 });
        rows.push(...w.rows);
        if (offset + 1000 >= w.totalRows) return { columns: w.columns, totalRows: w.totalRows, rows };
      }
    };
    const load = (lines: string[], name: string) => async (e: EngineClient) =>
      e.awaitJob<DatasetSummary>(
        await e.importFile({ kind: 'bytes', bytes: new TextEncoder().encode(`${lines.join('\n')}\n`), name }),
      );
    // Two wells read every 5 h 17 min 23 s through both of 2026's changes of London's clocks and
    // the turn of the year, some readings without a rate or a pressure, one time read twice.
    const wells = ['Well,Time,Oil (bbl/d),WHP (psia),Gas (Mscf/d)'];
    let n = 0;
    for (const [from, to] of [
      ['2026-03-26T00:00:00Z', '2026-04-01T00:00:00Z'],
      ['2026-10-22T00:00:00Z', '2026-10-28T00:00:00Z'],
      ['2026-12-29T00:00:00Z', '2027-01-03T00:00:00Z'],
    ] as const) {
      for (let t = Date.parse(from); t < Date.parse(to); t += 5 * 3_600_000 + 17 * 60_000 + 23_000) {
        const time = new Date(t).toISOString().replace('.000Z', 'Z');
        const oil = n % 11 === 3 ? '' : `${(n * 137) % 1009}.${n % 7}`;
        const whp = n % 13 === 5 ? '' : `${800 + ((n * 59) % 211)}.${n % 3}`;
        wells.push(`W-${(n % 2) + 1},${time},${oil},${whp},${(n * 71) % 503}.${n % 9}`);
        n++;
      }
    }
    wells.push(`${(wells[5] as string).split(',').slice(0, 2).join(',')},321.5,900.25,77.5`);
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Time-weighted', profile: { ...PROFILE } });
      const [ds] = await both('import', load(wells, 'wells.csv'));
      const [fresh] = await both('second import', load(wells, 'next.csv'));
      const schema = await lite.getSchema(ds.id);
      const col = (name: string) => schema.columns.find((c) => c.name === name)?.id ?? '';
      const [well, time, oil, whp, gas] = [col('Well'), col('Time'), col('Oil'), col('WHP'), col('Gas')];
      const step = (more: Record<string, unknown>) => ({
        kind: 'resample',
        time,
        interval: 'day',
        by: [well],
        aggregations: [
          { column: oil, method: 'time_mean' },
          { column: oil, method: 'time_total' },
          { column: oil, method: 'time_covered' },
          { column: whp, method: 'time_mean' },
          { column: whp, method: 'time_covered' },
          { column: gas, method: 'time_total' },
          { column: oil, method: 'mean' },
          { column: oil, method: 'first' },
        ],
        interpolation: 'step',
        gaps: 'mark',
        ...more,
      });
      // Held and in straight lines, by every interval, in zones whose days have 23, 24 and 25
      // hours, from hours across the day, with empty periods marked and left out.
      const ways: Record<string, unknown>[] = [
        {},
        { interpolation: 'linear' },
        { interval: 'hour' },
        { interval: 'hour', interpolation: 'linear', gaps: 'omit' },
        { zone: 'Europe/London', dayStart: 6 },
        { zone: 'Europe/London', dayStart: 6, interpolation: 'linear', gaps: 'omit' },
        { zone: 'Europe/London', dayStart: 1, interval: 'week', interpolation: 'linear' },
        { zone: 'America/Chicago', dayStart: 9, interval: 'month' },
        { zone: 'Antarctica/Troll', dayStart: 2, interpolation: 'linear' },
        { zone: 'Pacific/Kiritimati', dayStart: 23, interval: 'quarter' },
        { zone: 'UTC+05:45', dayStart: 6, interval: 'year', interpolation: 'linear' },
        { dayStart: 6, gaps: 'omit' },
      ];
      for (const way of ways) {
        const what = JSON.stringify(way);
        await both(`preview ${what}`, (e) => e.previewStep(ds.id, step(way) as StepInput));
        const [applied] = await both(`apply ${what}`, apply(ds.id, step(way)));
        const [rows] = await both(`rows ${what}`, output(ds.id));
        expect(rows.totalRows, what).toBe(applied.outputRows);
        // Totals of the oil rate, some of them fractions of a barrel.
        expect(
          rows.rows.some((r) => typeof r.cells[3] === 'number' && !Number.isInteger(r.cells[3])),
          what,
        ).toBe(true);
        await both(`remove ${what}`, async (e) => content(await e.removeStep(ds.id, applied.step.id, 'Next way')));
      }
      const production = step({ zone: 'Europe/London', dayStart: 6, interpolation: 'linear' });
      const [applied] = await both('apply', apply(ds.id, production));
      expect(applied.description).toBe(
        'Resample by day per Well: Oil (time-weighted mean), Oil (total over time), Oil (hours with a value), WHP (time-weighted mean), WHP (hours with a value), Gas (total over time), Oil (mean), Oil (first); empty days marked; days start at 06:00 in Europe/London; values in a straight line from each reading to the next',
      );
      const [made] = await both('schema', (e) => e.getSchema(ds.id, 'output'));
      expect(made.columns.map((c) => [c.name, c.unit.value])).toContainEqual(['Gas (total over time)', 'Mscf']);
      const [days] = await both('rows', output(ds.id));
      expect(days.rows.some((r) => r.cells.at(-1) === true)).toBe(true);
      await both('the entry', async (e) =>
        content((await e.listAudit({ action: ['step.apply'], order: 'desc', limit: 1 })).items[0] as AuditEntry),
      );
      await both('export', async (e) => {
        const r = await e.awaitJob<ExportResult>(await e.exportData({ datasetId: ds.id, profile: 'csv' }));
        return { csv: readZip(r.bytes as Uint8Array).readText('data.csv'), steps: r.manifest.steps };
      });
      // An edit to a reading changes the shares of the days it holds for alike.
      await both('an edit', async (e) =>
        (
          await e.decide({
            kind: 'edit_cell',
            datasetId: ds.id,
            rowId: 7,
            columnId: oil,
            value: { text: '1234.5' },
            reason: 'Well test',
          })
        ).map(content),
      );
      await both('rows after the edit', output(ds.id));

      // The recipe repeats the step on new data.
      const options = { name: 'Time-weighted days', export: null };
      const [a, b] = [
        await nat.client.saveRecipe({ datasetId: ds.id, ...options }),
        await lite.saveRecipe({ datasetId: ds.id, ...options }),
      ];
      expect({ ...a.recipe, savedAt: '' }).toEqual({ ...b.recipe, savedAt: '' });
      const file = (r: { bytes: Uint8Array; fileName: string }) => ({
        kind: 'bytes' as const,
        bytes: r.bytes,
        name: r.fileName,
      });
      const [px, py] = [await nat.client.planRecipe(fresh.id, file(a)), await lite.planRecipe(fresh.id, file(b))];
      expect({ ...px, recipe: null }).toEqual({ ...py, recipe: null });
      expect(px.fits).toBe(true);
      const [rx, ry] = [
        await nat.client.awaitJob<RecipeRun>(await nat.client.applyRecipe(fresh.id, file(a), 'Daily figures')),
        await lite.awaitJob<RecipeRun>(await lite.applyRecipe(fresh.id, file(b), 'Daily figures')),
      ];
      expect(rx).toEqual(ry);
      await both('the recipe output', output(fresh.id));

      // Each engine opens the other's project file, the values alike.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      await lite.awaitJob<SaveResult>(await lite.saveProject());
      const bytes = saved.bytes as Uint8Array;
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const { report, opened } = await openNatively(bytes);
      try {
        const theirs = await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
        );
        expect(theirs.checks.filter((c) => !c.ok)).toEqual([]);
        expect(report.checks.filter((c) => !c.ok)).toEqual([]);
        expect(await output(ds.id)(opened.client)).toEqual(await output(ds.id)(opener));
      } finally {
        stopNative(opened);
        opener.close();
      }

      // A daily report: each date's rate holds for its day.
      const report2 = [
        'Day,Well,Oil (bbl/d)',
        '2026-01-30,W-1,1000.5',
        '2026-01-31,W-1,1100.25',
        '2026-02-01,W-1,1200',
        '2026-02-03,W-1,1300',
        '2026-02-03,W-1,1400.75',
        '2026-02-01,W-2,',
        '2026-02-02,W-2,333.3',
      ];
      const [dated] = await both('import dates', load(report2, 'report.csv'));
      const daySchema = await lite.getSchema(dated.id);
      const dayCol = (name: string) => daySchema.columns.find((c) => c.name === name)?.id ?? '';
      const monthly = {
        kind: 'resample',
        time: dayCol('Day'),
        interval: 'month',
        by: [dayCol('Well')],
        aggregations: [
          { column: dayCol('Oil'), method: 'time_total' },
          { column: dayCol('Oil'), method: 'time_mean' },
          { column: dayCol('Oil'), method: 'time_covered' },
        ],
        gaps: 'mark',
      };
      await both('preview months of dates', (e) => e.previewStep(dated.id, monthly as StepInput));
      await both('apply months of dates', apply(dated.id, monthly));
      await both('months of dates', output(dated.id));

      // Every refusal alike.
      const base = step({});
      const cases: [string, unknown][] = [
        [fresh.id, { ...base, aggregations: [{ column: whp, method: 'time_total' }] }],
        [fresh.id, { ...base, aggregations: [{ column: well, method: 'time_mean' }] }],
        [fresh.id, { ...base, aggregations: [{ column: time, method: 'time_covered' }] }],
        [fresh.id, { ...base, aggregations: [{ column: oil, method: 'sum' }], interpolation: undefined }],
        [fresh.id, { ...base, aggregations: [{ column: oil, method: 'median' }] }],
        [
          fresh.id,
          {
            ...base,
            aggregations: [
              { column: oil, method: 'time_mean' },
              { column: oil, method: 'time_mean' },
            ],
          },
        ],
        [fresh.id, { ...base, interpolation: undefined }],
        [fresh.id, { ...base, interpolation: 'spline' }],
        [fresh.id, { ...base, interpolation: '' }],
        [fresh.id, { ...base, interpolation: null }],
        [fresh.id, { ...base, interpolation: 1 }],
        [fresh.id, { ...base, interpolation: true }],
        [fresh.id, { ...base, interpolation: ['step'] }],
        [fresh.id, { ...base, interpolation: { kind: 'step' } }],
        [fresh.id, { ...base, aggregations: [{ column: oil, method: 'mean' }] }],
        [fresh.id, { ...base, aggregations: [{ column: oil, method: 'mean' }], interpolation: 'spline' }],
        [dated.id, { ...monthly, interpolation: 'step' }],
        [dated.id, { ...monthly, interpolation: 'linear' }],
      ];
      for (const [datasetId, s] of cases) {
        const [refused] = await both(`refuses ${JSON.stringify(s)}`, (e) =>
          e.applyStep(datasetId, s as StepInput, 'Daily report'),
        );
        expect(refused, JSON.stringify(s)).toMatchObject({ code: 'INVALID_INPUT' });
        await both(`previews no ${JSON.stringify(s)}`, (e) => e.previewStep(datasetId, s as StepInput));
      }
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 180_000);

  it('calculates columns as the TypeScript engine does: values, units, checks, edits, lineage, recipes, project files and refusals', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    // A step's result carries its entry, whose time is each engine's clock's; the rest does not.
    const apply =
      (datasetId: string, s: unknown, reason = 'Derived figures') =>
      async (e: EngineClient) => {
        const r = await e.awaitJob<StepResult>(await e.applyStep(datasetId, s as StepInput, reason));
        return {
          step: r.step,
          description: r.description,
          descriptionText: r.descriptionText,
          outputRows: r.outputRows,
        };
      };
    const rows = (datasetId: string, stage: 'working' | 'output') => async (e: EngineClient) => {
      const out: RowWindow['rows'] = [];
      for (let offset = 0; ; offset += 1000) {
        const w = await e.getRows({ datasetId, stage, offset, limit: 1000 });
        out.push(...w.rows);
        if (offset + 1000 >= w.totalRows) return { columns: w.columns, totalRows: w.totalRows, rows: out };
      }
    };
    const issues = (datasetId: string) => async (e: EngineClient) =>
      (await e.listIssues({ datasetId, limit: 1000 })).items.map((i) => {
        const { id: _id, firstSeenSeq: _f, lastCheckedSeq: _l, ...rest } = i;
        return rest;
      });
    type Calc = { column: string } | { value: number } | { op: string; left: Calc; right: Calc };
    const col = (column: string): Calc => ({ column });
    const num = (value: number): Calc => ({ value });
    const op = (o: string, left: Calc, right: Calc): Calc => ({ op: o, left, right });
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Calculate', profile: { ...PROFILE } });
      const golden = { kind: 'path' as const, path: fixturePath('csv_well_daily_golden.csv') };
      const [ds] = await both('import', async (e) => e.awaitJob<DatasetSummary>(await e.importFile(golden)));
      const [fresh] = await both('second import', async (e) => e.awaitJob<DatasetSummary>(await e.importFile(golden)));
      const schema = await lite.getSchema(ds.id);
      const id = (name: string) => schema.columns.find((c) => c.name === name)?.id ?? '';
      const half = (c: string) => op('multiply', col(c), num(0.5));
      await both('checks', async (e) => (await e.awaitJob<CheckSummary>(await e.runChecks(ds.id))).issues);
      await both(
        'a conversion',
        apply(ds.id, { kind: 'convert_unit', columnId: id('Water cut'), toUnit: 'fraction', mode: 'add_column' }),
      );
      const calcs: [string, Calc][] = [
        ['GOR', op('divide', col(id('Gas')), col(id('Oil')))],
        ['Water', op('multiply', col(id('Oil')), col(`${id('Water cut')}~fraction`))],
        ['Net oil', op('subtract', col(id('Oil')), op('multiply', col(id('Oil')), col(`${id('Water cut')}~fraction`)))],
        ['Short of plan', op('subtract', col(id('Oil')), num(3000))],
        ['Pressure drop', op('subtract', col(id('Pressure')), half(id('Pressure')))],
        ['Warmer', op('add', col(id('Temperature')), op('subtract', col(id('Temperature')), half(id('Temperature'))))],
        ['Nothing', op('divide', col(id('Oil')), op('subtract', col(id('Oil')), col(id('Oil'))))],
        ['Tiny', op('multiply', op('divide', num(1), col(id('Gas'))), num(1e-300))],
        ['Huge', op('multiply', col(id('Gas')), num(1e306))],
        ['Inverse', op('divide', num(-1), op('subtract', col(id('Oil')), col(id('Oil'))))],
      ];
      for (const [name, expression] of calcs) {
        await both(`preview ${name}`, (e) =>
          e.previewStep(ds.id, { kind: 'calculate', name, expression } as StepInput),
        );
        await both(`apply ${name}`, apply(ds.id, { kind: 'calculate', name, expression }));
      }
      await both('working schema', (e) => e.getSchema(ds.id));
      await both('working rows', rows(ds.id, 'working'));
      // The checks see the calculated columns: a volume rate below zero is impossible.
      await both('issues after the steps', issues(ds.id));
      const gor = `${id('Gas')}~calc_GOR`;
      await both('statistics', (e) => e.getColumnStats(ds.id, gor));
      // Each entry's time is each engine's clock's; the rest of the lineage is not.
      await both('lineage', async (e) => {
        const l = await e.explainCell(ds.id, 3, gor);
        return { ...l, history: l.history.map(({ at: _at, ...h }) => h) };
      });
      // An edit of the second column a calculation reads changes its value and its checks.
      await both('an edit', async (e) =>
        (
          await e.decide({
            kind: 'edit_cell',
            datasetId: ds.id,
            rowId: 3,
            columnId: id('Oil'),
            value: { text: '10' },
            reason: 'Choked back',
          })
        ).map(content),
      );
      await both('rows after the edit', (e) => e.getRows({ datasetId: ds.id, stage: 'working', offset: 0, limit: 6 }));
      await both('issues after the edit', issues(ds.id));
      await both(
        'a filter on a calculated column',
        apply(ds.id, { kind: 'filter', predicate: { column: gor, op: 'gt', value: 1.2 } }),
      );
      await both('output rows', rows(ds.id, 'output'));
      await both('export', async (e) => {
        const r = await e.awaitJob<ExportResult>(await e.exportData({ datasetId: ds.id, profile: 'csv' }));
        return { csv: readZip(r.bytes as Uint8Array).readText('data.csv'), dataset: r.manifest.dataset };
      });
      const steps = (await lite.getProject()).datasets.find((d) => d.id === ds.id)?.steps ?? [];
      const fraction = steps.find((x) => x.kind === 'convert_unit')?.id ?? '';
      await both('refuses removing a step a calculation reads', (e) => e.removeStep(ds.id, fraction, 'Not needed'));

      // The recipe repeats the calculations on new data.
      const options = { name: 'Derived figures', export: null };
      const [a, b] = [
        await nat.client.saveRecipe({ datasetId: ds.id, ...options }),
        await lite.saveRecipe({ datasetId: ds.id, ...options }),
      ];
      expect({ ...a.recipe, savedAt: '' }).toEqual({ ...b.recipe, savedAt: '' });
      const file = (r: { bytes: Uint8Array; fileName: string }) => ({
        kind: 'bytes' as const,
        bytes: r.bytes,
        name: r.fileName,
      });
      const [px, py] = [await nat.client.planRecipe(fresh.id, file(a)), await lite.planRecipe(fresh.id, file(b))];
      expect({ ...px, recipe: null }).toEqual({ ...py, recipe: null });
      expect(px.fits).toBe(true);
      const [x, y] = [
        await nat.client.awaitJob<RecipeRun>(await nat.client.applyRecipe(fresh.id, file(a), 'Next month')),
        await lite.awaitJob<RecipeRun>(await lite.applyRecipe(fresh.id, file(b), 'Next month')),
      ];
      expect(x).toEqual(y);
      await both('the recipe rows', rows(fresh.id, 'working'));

      // Each engine opens the native engine's project file with every digest matching.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      await lite.awaitJob<SaveResult>(await lite.saveProject());
      const bytes = saved.bytes as Uint8Array;
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const { report, opened } = await openNatively(bytes);
      try {
        const theirs = await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
        );
        expect(theirs.checks.filter((c) => !c.ok)).toEqual([]);
        expect(report.checks.filter((c) => !c.ok)).toEqual([]);
        expect(await rows(ds.id, 'working')(opened.client)).toEqual(await rows(ds.id, 'working')(opener));
      } finally {
        stopNative(opened);
        opener.close();
      }

      // Every refusal alike, through a preview and an apply.
      const physical = { kind: 'path' as const, path: fixturePath('csv_physical_impossible.csv') };
      const [pi] = await both('third import', async (e) => e.awaitJob<DatasetSummary>(await e.importFile(physical)));
      const ps = await lite.getSchema(pi.id);
      const pid = (name: string) => ps.columns.find((c) => c.name === name)?.id ?? '';
      await both(
        'to bar',
        apply(pi.id, { kind: 'convert_unit', columnId: pid('Pressure'), toUnit: 'bar', mode: 'add_column' }),
      );
      await both(
        'to degF',
        apply(pi.id, { kind: 'convert_unit', columnId: pid('Temperature'), toUnit: 'degF', mode: 'add_column' }),
      );
      await both(
        'GOR (a)',
        apply(pi.id, {
          kind: 'calculate',
          name: 'GOR (a)',
          expression: op('divide', col(pid('Gas')), col(pid('Oil'))),
        }),
      );
      const deep = Array.from({ length: 21 }).reduce<Calc>((e) => op('add', e, num(1)), col(pid('Oil')));
      const bar = `${pid('Pressure')}~bar`;
      const degF = `${pid('Temperature')}~degF`;
      const calc = (expression: unknown, name: unknown = 'Result') => ({ kind: 'calculate', name, expression });
      const refusals: unknown[] = [
        calc(col(pid('Oil')), ' '),
        calc(col(pid('Oil')), 5),
        calc(col(pid('Oil')), 'Oil'),
        calc(col('c99')),
        calc({ column: 7 }),
        calc({ column: null }),
        calc({ column: [1, null, 'x'] }),
        calc(col(pid('well_id'))),
        calc({ op: 'power', left: col(pid('Oil')), right: num(2) }),
        calc({ op: null, left: col(pid('Oil')), right: num(2) }),
        calc(op('add', col(pid('Oil')), { value: '12' } as never)),
        calc(op('add', col(pid('Oil')), { value: null } as never)),
        calc([]),
        calc(null),
        calc({ op: 'add', left: col(pid('Oil')) }),
        calc(deep),
        calc(op('add', num(1), num(2))),
        calc(op('add', col(pid('Pressure')), col(pid('Oil')))),
        calc(op('subtract', col(pid('Pressure')), col(bar))),
        calc(op('subtract', col(pid('Pressure')), col(pid('WHP')))),
        calc(op('subtract', col(bar), half(bar))),
        calc(op('add', col(pid('Temperature')), op('subtract', col(degF), half(degF)))),
        calc(op('add', op('subtract', col(degF), half(degF)), col(pid('Temperature')))),
        calc(op('add', col(bar), op('subtract', col(pid('Pressure')), half(pid('Pressure'))))),
        calc(op('subtract', op('subtract', col(pid('WHP')), half(pid('WHP'))), col(pid('WHP')))),
        calc(op('add', op('divide', col(pid('Gas')), col(pid('Oil'))), col(pid('Oil')))),
        calc(op('add', col(pid('Oil')), op('divide', col(pid('Gas')), col(pid('Oil'))))),
        calc(op('divide', col(pid('Gas')), col(pid('Oil'))), 'GOR [a]'),
      ];
      for (const r of refusals) {
        await both(`refuses ${JSON.stringify(r)}`, (e) => e.applyStep(pi.id, r as StepInput, 'Derived figures'));
        await both(`previews no ${JSON.stringify(r)}`, (e) => e.previewStep(pi.id, r as StepInput));
      }
      await both(
        'a gauge pressure difference',
        apply(pi.id, calc(op('subtract', col(pid('WHP')), half(pid('WHP'))), 'WHP drop')),
      );
      await both('its schema', (e) => e.getSchema(pi.id));
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 180_000);

  it('joins datasets as the TypeScript engine does: lookups kept as recorded, unmatched rows, edits, recipes, project files and refusals', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    // A step's result carries its entry, whose time is each engine's clock's; the rest does not.
    const apply =
      (datasetId: string, s: unknown, reason = 'Well attributes') =>
      async (e: EngineClient) => {
        const r = await e.awaitJob<StepResult>(await e.applyStep(datasetId, s as StepInput, reason));
        return {
          step: r.step,
          description: r.description,
          descriptionText: r.descriptionText,
          outputRows: r.outputRows,
        };
      };
    const rows = (datasetId: string, stage: 'working' | 'output') => async (e: EngineClient) => {
      const out: RowWindow['rows'] = [];
      for (let offset = 0; ; offset += 1000) {
        const w = await e.getRows({ datasetId, stage, offset, limit: 1000 });
        out.push(...w.rows);
        if (offset + 1000 >= w.totalRows) return { columns: w.columns, totalRows: w.totalRows, rows: out };
      }
    };
    const issues = (datasetId: string) => async (e: EngineClient) =>
      (await e.listIssues({ datasetId, limit: 1000 })).items.map((i) => {
        const { id: _id, firstSeenSeq: _f, lastCheckedSeq: _l, ...rest } = i;
        return rest;
      });
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Join', profile: { ...PROFILE } });
      const imported = (name: FixtureName) => async (e: EngineClient) =>
        e.awaitJob<DatasetSummary>(await e.importFile({ kind: 'path', path: fixturePath(name) }));
      const [daily] = await both('daily', imported('csv_well_daily_golden.csv'));
      const [wells] = await both('wells', imported('gpkg_wells_points_wgs84.gpkg'));
      const [copy] = await both('a copy', imported('csv_well_daily_golden.csv'));
      const [d, w] = [await lite.getSchema(daily.id), await lite.getSchema(wells.id)];
      const here = (name: string) => d.columns.find((c) => c.name === name)?.id ?? '';
      const there = (name: string) => w.columns.find((c) => c.name === name)?.id ?? '';
      await both('checks', async (e) => (await e.awaitJob<CheckSummary>(await e.runChecks(daily.id))).issues);
      const join = {
        kind: 'join',
        datasetId: wells.id,
        keys: [{ left: here('well_id'), right: there('well_id') }],
        columns: [
          { column: there('operator'), name: 'Operator' },
          { column: there('tvd_m'), name: 'TVD' },
          { column: there('online'), name: 'Online' },
          { column: there('spud_date'), name: 'Spudded' },
          { column: there('last_test'), name: 'Last test' },
          { column: there('slots'), name: 'Slots' },
          { column: there('well_id'), name: 'Well' },
        ],
      };
      await both('preview', (e) => e.previewStep(daily.id, join as StepInput));
      const [joined] = await both('apply', apply(daily.id, join));
      await both('working schema', (e) => e.getSchema(daily.id));
      await both('working rows', rows(daily.id, 'working'));
      await both('issues', issues(daily.id));
      // The list changes afterwards; the join keeps it as it was when it was recorded.
      await both(
        'a filter on the list',
        apply(
          wells.id,
          { kind: 'filter', predicate: { column: there('well_id'), op: 'ne', value: 'NS-B03' } },
          'Shut in',
        ),
      );
      await both('rows as recorded', rows(daily.id, 'working'));
      const remarks = { ...join, columns: [{ column: there('remarks'), name: 'Remarks' }] };
      await both('a second preview', (e) => e.previewStep(daily.id, remarks as StepInput));
      await both('a second join', apply(daily.id, remarks));
      // An edit of a key here finds another row there.
      await both('an edit of a key', async (e) =>
        (
          await e.decide({
            kind: 'edit_cell',
            datasetId: daily.id,
            rowId: 0,
            columnId: here('well_id'),
            value: { text: 'NS-A03' },
            reason: 'Mislabelled',
          })
        ).map(content),
      );
      await both('rows after the edit', (e) =>
        e.getRows({ datasetId: daily.id, stage: 'working', offset: 0, limit: 4 }),
      );
      await both('issues after the edit', issues(daily.id));
      const tvd = `${here('well_id')}~join_TVD`;
      await both('lineage', async (e) => {
        const l = await e.explainCell(daily.id, 0, tvd);
        return { ...l, history: l.history.map(({ at: _at, ...h }) => h) };
      });
      await both('statistics', (e) => e.getColumnStats(daily.id, tvd));
      await both(
        'a filter on a joined column',
        apply(daily.id, {
          kind: 'filter',
          predicate: { column: `${here('well_id')}~join_Operator`, op: 'eq', value: 'Forties Oil' },
        }),
      );
      await both('output rows', rows(daily.id, 'output'));
      await both('export', async (e) => {
        const r = await e.awaitJob<ExportResult>(await e.exportData({ datasetId: daily.id, profile: 'csv' }));
        return { csv: readZip(r.bytes as Uint8Array).readText('data.csv'), dataset: r.manifest.dataset };
      });
      await both('refuses removing a join a filter reads', (e) => e.removeStep(daily.id, joined.step.id, 'Not needed'));

      // Two keys, a date-time among them: the copy less its repeated day joins as a lookup.
      const c = await lite.getSchema(copy.id);
      const cid = (name: string) => c.columns.find((x) => x.name === name)?.id ?? '';
      const byDay = {
        kind: 'join',
        datasetId: copy.id,
        keys: [
          { left: here('well_id'), right: cid('well_id') },
          { left: here('date'), right: cid('date') },
        ],
        columns: [{ column: cid('Oil'), name: 'Oil as sent' }],
      };
      await both('refuses a repeated day', (e) => e.previewStep(daily.id, byDay as StepInput));
      await both(
        'leave the repeated day out',
        apply(
          copy.id,
          {
            kind: 'filter',
            predicate: {
              not: {
                all: [
                  { column: cid('well_id'), op: 'eq', value: 'NS-A02' },
                  {
                    column: cid('date'),
                    op: 'between',
                    low: { datetime: '2026-01-15T00:00:00.000Z' },
                    high: { datetime: '2026-01-15T23:59:59.999Z' },
                  },
                ],
              },
            },
          },
          'Repeated day',
        ),
      );
      await both('preview by day', (e) => e.previewStep(daily.id, byDay as StepInput));
      await both('join by day', apply(daily.id, byDay));
      await both('rows by day', rows(daily.id, 'working'));

      // The recipe repeats the joins on new data.
      const options = { name: 'Well attributes', export: null };
      const [a, b] = [
        await nat.client.saveRecipe({ datasetId: daily.id, ...options }),
        await lite.saveRecipe({ datasetId: daily.id, ...options }),
      ];
      expect({ ...a.recipe, savedAt: '' }).toEqual({ ...b.recipe, savedAt: '' });
      const [fresh] = await both('new data', imported('csv_well_daily_golden.csv'));
      const file = (r: { bytes: Uint8Array; fileName: string }) => ({
        kind: 'bytes' as const,
        bytes: r.bytes,
        name: r.fileName,
      });
      const [px, py] = [await nat.client.planRecipe(fresh.id, file(a)), await lite.planRecipe(fresh.id, file(b))];
      expect({ ...px, recipe: null }).toEqual({ ...py, recipe: null });
      expect(px.fits).toBe(true);
      const [x, y] = [
        await nat.client.awaitJob<RecipeRun>(await nat.client.applyRecipe(fresh.id, file(a), 'Next month')),
        await lite.awaitJob<RecipeRun>(await lite.applyRecipe(fresh.id, file(b), 'Next month')),
      ];
      expect(x).toEqual(y);
      await both('the recipe rows', rows(fresh.id, 'working'));

      // Each engine opens the native engine's project file with every digest matching.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      await lite.awaitJob<SaveResult>(await lite.saveProject());
      const bytes = saved.bytes as Uint8Array;
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const { report, opened } = await openNatively(bytes);
      try {
        const theirs = await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
        );
        expect(theirs.checks.filter((k) => !k.ok)).toEqual([]);
        expect(report.checks.filter((k) => !k.ok)).toEqual([]);
        expect(await rows(daily.id, 'working')(opened.client)).toEqual(await rows(daily.id, 'working')(opener));
      } finally {
        stopNative(opened);
        opener.close();
      }

      // Every refusal alike, through a preview and an apply.
      const key = [{ left: here('well_id'), right: there('well_id') }];
      const add = [{ column: there('operator'), name: 'Operator again' }];
      const j = (patch: Record<string, unknown>) => ({
        kind: 'join',
        datasetId: wells.id,
        keys: key,
        columns: add,
        ...patch,
      });
      const refusals: unknown[] = [
        j({ datasetId: 'd9' }),
        j({ datasetId: 7 }),
        j({ datasetId: undefined }),
        j({
          datasetId: copy.id,
          keys: [{ left: here('well_id'), right: cid('well_id') }],
          columns: [{ column: cid('Oil'), name: 'X' }],
        }),
        j({ datasetId: daily.id }),
        j({ keys: [] }),
        j({ keys: 'well_id' }),
        j({ keys: [{ left: here('well_id') }] }),
        j({ keys: [{ left: 'c99', right: there('well_id') }] }),
        j({ keys: [{ left: here('well_id'), right: 'c99' }] }),
        j({ keys: [{ left: here('well_id'), right: there('geometry') }] }),
        j({ keys: [{ left: here('well_id'), right: there('slots') }] }),
        j({ keys: [{ left: here('Oil'), right: there('tvd_m') }] }),
        j({ keys: [...key, { left: here('well_id'), right: there('operator') }] }),
        j({ keys: [...key, { left: here('Oil'), right: there('well_id') }] }),
        j({ columns: [] }),
        j({ columns: [{ column: there('operator') }] }),
        j({ columns: [{ column: 'c99', name: 'X' }] }),
        j({ columns: [{ column: there('geometry'), name: 'Where' }] }),
        j({ columns: [...add, { column: there('operator'), name: 'Again' }] }),
        j({ columns: [{ column: there('operator'), name: ' ' }] }),
        j({ columns: [{ column: there('operator'), name: 'Oil' }] }),
        j({ columns: [{ column: there('operator'), name: 'Operator' }] }),
        j({
          columns: [
            { column: there('operator'), name: 'A b' },
            { column: there('remarks'), name: 'A-b' },
          ],
        }),
        j({ keys: [{ left: here('well_id'), right: there('operator') }] }),
        j({ keys: [{ left: here('well_id'), right: there('remarks') }] }),
      ];
      for (const r of refusals) {
        await both(`refuses ${JSON.stringify(r)}`, (e) => e.applyStep(daily.id, r as StepInput, 'Well attributes'));
        await both(`previews no ${JSON.stringify(r)}`, (e) => e.previewStep(daily.id, r as StepInput));
      }
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 180_000);

  it('reads local times as the TypeScript engine does: repeated times, series, exclusions, edits, checks, recipes, project files and refusals', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const load =
      (lines: string[], name: string) =>
      async (e: EngineClient): Promise<DatasetSummary> => {
        const bytes = new TextEncoder().encode(`${lines.join('\n')}\n`);
        return e.awaitJob<DatasetSummary>(await e.importFile({ kind: 'bytes', bytes, name }));
      };
    const columnOf = async (datasetId: string, name: string) =>
      (await lite.getSchema(datasetId)).columns.find((c) => c.name === name)?.id ?? '';
    // A step's result carries its entry, whose time is each engine's clock's; the rest does not.
    const apply =
      (datasetId: string, s: unknown, reason = 'Logged in local time') =>
      async (e: EngineClient) => {
        const r = await e.awaitJob<StepResult>(await e.applyStep(datasetId, s as StepInput, reason));
        return { ...r, audit: content(r.audit) };
      };
    /** A step's refusal, whether its request or its job refuses it. */
    const refused = (datasetId: string, s: unknown) => async (e: EngineClient) => {
      await e.awaitJob(await e.applyStep(datasetId, s as StepInput, 'Logged in local time'));
      return 'no refusal';
    };
    const rows = (datasetId: string, stage: 'working' | 'output') => async (e: EngineClient) => {
      const out: RowWindow['rows'] = [];
      for (let offset = 0; ; offset += 1000) {
        const w = await e.getRows({ datasetId, stage, offset, limit: 1000 });
        out.push(...w.rows);
        if (offset + 1000 >= w.totalRows) return { columns: w.columns, totalRows: w.totalRows, rows: out };
      }
    };
    const issues = (datasetId: string) => async (e: EngineClient) =>
      (await e.listIssues({ datasetId, limit: 1000 })).items.map((i) => {
        const { id: _id, firstSeenSeq: _f, lastCheckedSeq: _l, ...rest } = i;
        return rest;
      });
    const checks = (datasetId: string) => async (e: EngineClient) =>
      (await e.awaitJob<CheckSummary>(await e.runChecks(datasetId))).issues;
    const decide = (d: unknown) => async (e: EngineClient) => (await e.decide(d as Decision)).map(content);
    const local = (columnId: unknown, zone: unknown, by: unknown = []) => ({ kind: 'local_time', columnId, zone, by });
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Local time', profile: { ...PROFILE } });
      // A pressure log kept in London time through the night the clocks went back (25 October
      // 2026, 02:00 BST to 01:00 GMT): two wells, each logged in time order, their rows mixed.
      const log = [
        'Well,Time,Pressure',
        'W-1,2026-10-25 00:30:00,101',
        'W-2,2026-10-25 01:00:00,201',
        'W-1,2026-10-25 01:30:00,102',
        'W-2,2026-10-25 01:30:00,202',
        'W-1,2026-10-25 01:00:00,103',
        'W-1,2026-10-25 01:30:00,104',
        'W-2,2026-10-25 01:00:00,203',
        'W-1,2026-10-25 02:00:00,105',
        'W-2,,204',
      ];
      const [ds] = await both('import', load(log, 'log.csv'));
      const [fresh] = await both('second import', load(log, 'next.csv'));
      const [time, well, pressure] = [
        await columnOf(ds.id, 'Time'),
        await columnOf(ds.id, 'Well'),
        await columnOf(ds.id, 'Pressure'),
      ];
      const utc = `${time}~utc`;
      await both('the registry', (e) => e.listTimeZones());
      await both('checks', checks(ds.id));
      // Each well in its own order, the log as one series, other names, other zones, fixed offsets.
      const ways: [string, string[]][] = [
        ['Europe/London', [well]],
        ['Europe/London', []],
        ['Europe/Jersey', [well]],
        ['Europe/London', [well, pressure]],
        ['Europe/London', [pressure]],
        ['Europe/Dublin', [well]],
        ['America/Chicago', [well]],
        ['Australia/Lord_Howe', [well]],
        ['UTC+05:45', [well]],
        ['UTC-03:30', []],
        ['UTC+00:00', []],
        ['UTC+14:00', [well]],
        ['UTC-12:00', [well]],
      ];
      for (const [zone, by] of ways) {
        await both(`preview ${zone} by ${by.length} columns`, (e) =>
          e.previewStep(ds.id, local(time, zone, by) as StepInput),
        );
      }
      const step = local(time, 'Europe/London', [well]);
      const [applied] = await both('apply', apply(ds.id, step));
      for (const stage of ['working', 'output'] as const) {
        await both(`${stage} schema`, (e) => e.getSchema(ds.id, stage));
        await both(`${stage} rows`, rows(ds.id, stage));
      }
      // The note that the times name no zone is resolved once they are read as instants.
      await both('checks after the step', checks(ds.id));
      await both('issues after the step', issues(ds.id));
      await both('the entry', async (e) =>
        content((await e.listAudit({ action: ['step.apply'], order: 'desc', limit: 1 })).items[0] as AuditEntry),
      );
      await both('statistics', (e) => e.getColumnStats(ds.id, utc));
      await both('lineage', async (e) => {
        const l = await e.explainCell(ds.id, 4, utc);
        return { ...l, history: l.history.map(({ at: _at, ...h }) => h) };
      });

      // Edits of the times and of the series are read again. A time an edit makes one the clocks
      // skipped, or puts outside the registry's years, is empty.
      const edits: [number, string, string][] = [
        [4, time, '2026-10-25 01:45:00'],
        [1, well, 'W-1'],
        [0, time, '1969-12-31 23:00:00'],
        [7, time, '2026-03-29 01:30:00'],
        [8, time, '2026-10-25 01:15:00'],
        [3, time, ''],
      ];
      for (const [rowId, columnId, text] of edits) {
        const edit = { kind: 'edit_cell', datasetId: ds.id, rowId, columnId, value: { text }, reason: 'Logger record' };
        await both(`edit row ${rowId}`, decide(edit));
        await both(`rows after editing row ${rowId}`, rows(ds.id, 'working'));
      }
      await both('checks after the edits', checks(ds.id));
      await both('issues after the edits', issues(ds.id));
      await both(
        'refuses an edit of the instants',
        decide({
          kind: 'edit_cell',
          datasetId: ds.id,
          rowId: 2,
          columnId: utc,
          value: { text: '2026-10-25 00:00:00' },
          reason: 'Logger record',
        }),
      );
      // Excluded rows are not read, and the rest of their series is read without them.
      const [excluded] = await both(
        'exclude rows',
        decide({ kind: 'exclude_rows', datasetId: ds.id, rows: [2, 6], reason: 'Logger restarted' }),
      );
      await both('rows after the exclusion', rows(ds.id, 'working'));
      await both('preview with rows excluded', (e) =>
        e.previewStep(ds.id, local(time, 'Europe/Dublin', [well]) as StepInput),
      );
      await both(
        'revert the exclusion',
        decide({ kind: 'revert', seq: excluded[0]?.seq, reason: 'The rows are real' }),
      );
      await both('rows after the revert', rows(ds.id, 'working'));
      await both(
        'exclude again',
        decide({ kind: 'exclude_rows', datasetId: ds.id, rows: [5], reason: 'Logger restarted' }),
      );

      // Filters read the instants; the reading a filter reads cannot be removed or read again.
      await both(
        'a filter on the instants',
        apply(ds.id, {
          kind: 'filter',
          predicate: { column: utc, op: 'ge', value: { datetime: '2026-10-25T00:30:00.000Z' } },
        }),
      );
      await both('output rows after the filter', rows(ds.id, 'output'));
      await both('export', async (e) => {
        const r = await e.awaitJob<ExportResult>(await e.exportData({ datasetId: ds.id, profile: 'csv' }));
        return { csv: readZip(r.bytes as Uint8Array).readText('data.csv'), dataset: r.manifest.dataset };
      });
      await both('refuses removing the reading', (e) => e.removeStep(ds.id, applied.step.id, 'Not needed'));
      await both('refuses a second reading', refused(ds.id, local(utc, 'Europe/Dublin')));

      // The recipe reads the next log the same way, and its plan names times it would refuse.
      const options = { name: 'Night log', export: null };
      const [a, b] = [
        await nat.client.saveRecipe({ datasetId: ds.id, ...options }),
        await lite.saveRecipe({ datasetId: ds.id, ...options }),
      ];
      expect({ ...a.recipe, savedAt: '' }).toEqual({ ...b.recipe, savedAt: '' });
      const file = (r: { bytes: Uint8Array; fileName: string }) => ({
        kind: 'bytes' as const,
        bytes: r.bytes,
        name: r.fileName,
      });
      const [px, py] = [await nat.client.planRecipe(fresh.id, file(a)), await lite.planRecipe(fresh.id, file(b))];
      expect({ ...px, recipe: null }).toEqual({ ...py, recipe: null });
      expect(px.fits).toBe(true);
      const [x, y] = [
        await nat.client.awaitJob<RecipeRun>(await nat.client.applyRecipe(fresh.id, file(a), 'The next night')),
        await lite.awaitJob<RecipeRun>(await lite.applyRecipe(fresh.id, file(b), 'The next night')),
      ];
      expect(x).toEqual(y);
      await both('the recipe rows', rows(fresh.id, 'output'));
      const spring = ['Well,Time,Pressure', 'W-1,2026-03-29 00:30:00,101', 'W-1,2026-03-29 01:30:00,102'];
      const [sp] = await both('a spring log', load(spring, 'spring.csv'));
      const [sx, sy] = [await nat.client.planRecipe(sp.id, file(a)), await lite.planRecipe(sp.id, file(b))];
      expect({ ...sx, recipe: null }).toEqual({ ...sy, recipe: null });
      expect(sx.fits).toBe(false);
      await both('refuses the recipe there', async (e) =>
        e.awaitJob(await e.applyRecipe(sp.id, file(e === lite ? b : a), 'The spring night')),
      );

      // Each engine opens the other's project file, with every digest matching.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      const mine = await lite.awaitJob<SaveResult>(await lite.saveProject());
      const bytes = saved.bytes as Uint8Array;
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const { report, opened } = await openNatively(bytes);
      const back = await openNatively(mine.bytes as Uint8Array);
      try {
        const theirs = await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
        );
        expect(theirs.checks.filter((c) => !c.ok)).toEqual([]);
        expect(report.checks.filter((c) => !c.ok)).toEqual([]);
        expect(back.report.checks.filter((c) => !c.ok)).toEqual([]);
        for (const stage of ['working', 'output'] as const) {
          const want = await rows(ds.id, stage)(lite);
          expect(await rows(ds.id, stage)(opened.client), stage).toEqual(want);
          expect(await rows(ds.id, stage)(opener), stage).toEqual(want);
          expect(await rows(ds.id, stage)(back.opened.client), stage).toEqual(want);
        }
      } finally {
        stopNative(opened);
        stopNative(back.opened);
        opener.close();
      }

      // A log newest first is read from its last row; a resample after the reading sees instants.
      const newest = [
        'Time,Rate',
        '2026-10-25 02:15:00,5',
        '2026-10-25 01:45:00,4',
        '2026-10-25 01:15:00,3',
        '2026-10-25 01:45:00,2',
        '2026-10-25 01:15:00,1',
      ];
      const [desc] = await both('a log newest first', load(newest, 'desc.csv'));
      const [descTime, rate] = [await columnOf(desc.id, 'Time'), await columnOf(desc.id, 'Rate')];
      await both('preview newest first', (e) => e.previewStep(desc.id, local(descTime, 'Europe/Jersey') as StepInput));
      await both('apply newest first', apply(desc.id, local(descTime, 'Europe/Jersey')));
      await both('rows newest first', rows(desc.id, 'working'));
      const hourly = {
        kind: 'resample',
        time: `${descTime}~utc`,
        interval: 'hour',
        by: [],
        aggregations: [
          { column: rate, method: 'first' },
          { column: rate, method: 'last' },
          { column: rate, method: 'sum' },
          { column: `${descTime}~utc`, method: 'min' },
        ],
        gaps: 'mark',
      };
      await both('preview a resample of the instants', (e) => e.previewStep(desc.id, hourly as StepInput));
      await both('resample the instants', apply(desc.id, hourly));
      await both('the hourly rows', rows(desc.id, 'output'));

      // Series told apart by a geometry: the same point written another way is the same series.
      const point = (coordinates: string, typeFirst: boolean) =>
        typeFirst ? `{"type":"Point","coordinates":${coordinates}}` : `{"coordinates":${coordinates},"type":"Point"}`;
      const features: [string, string][] = [
        [point('[1,2]', true), '2026-10-25 01:30:00'],
        [point('[3,4]', true), '2026-10-25 01:00:00'],
        [point('[1,2]', false), '2026-10-25 01:00:00'],
        [point('[1.0,2.0]', true), '2026-10-25 01:30:00'],
        [point('[3,4]', false), '2026-10-25 01:30:00'],
      ];
      const places = `{"type":"FeatureCollection","features":[${features
        .map(([g, t]) => `{"type":"Feature","geometry":${g},"properties":{"Time":"${t}"}}`)
        .join(',')}]}`;
      const [geo] = await both('a log of places', async (e) =>
        e.awaitJob<DatasetSummary>(
          await e.importFile({ kind: 'bytes', bytes: new TextEncoder().encode(places), name: 'places.geojson' }),
        ),
      );
      const geoSchema = await lite.getSchema(geo.id);
      const geoTime = geoSchema.columns.find((c) => c.type.value === 'datetime')?.id ?? '';
      const geometry = geoSchema.columns.find((c) => c.type.value === 'geometry')?.id ?? '';
      expect([geoTime, geometry].every((c) => c !== '')).toBe(true);
      await both('preview by places', (e) =>
        e.previewStep(geo.id, local(geoTime, 'Europe/London', [geometry]) as StepInput),
      );
      await both('read by places', apply(geo.id, local(geoTime, 'Europe/London', [geometry])));
      await both('the places rows', rows(geo.id, 'working'));

      // Every refusal alike, through a preview and an apply.
      const [bad] = await both('a third import', load(log, 'refusals.csv'));
      const [bt, bw, bp] = [
        await columnOf(bad.id, 'Time'),
        await columnOf(bad.id, 'Well'),
        await columnOf(bad.id, 'Pressure'),
      ];
      const zones: unknown[] = [
        'Europe/Londres',
        'europe/london',
        'GMT',
        'UTC',
        'Z',
        'UTC+5:30',
        'UTC+14:15',
        'UTC-12:15',
        'UTC-00:00',
        'UTC+05:20',
        'UTC+05:30 ',
        ' Europe/London',
        '',
        7,
        null,
        ['Europe/London'],
      ];
      const refusals: unknown[] = [
        local('c99', 'Europe/London'),
        local(bp, 'Europe/London'),
        local(bw, 'Europe/London'),
        local(5, 'Europe/London'),
        ...zones.map((z) => local(bt, z)),
        local(bt, 'Europe/London', 'Well'),
        local(bt, 'Europe/London', null),
        local(bt, 'Europe/London', ['c99']),
        local(bt, 'Europe/London', [bt]),
        local(bt, 'Europe/London', [bw, bw]),
        local(bt, 'Europe/London', [5]),
        { kind: 'local_time', columnId: bt, zone: 'Europe/London' },
        { kind: 'local_time', zone: 'Europe/London', by: [] },
      ];
      for (const r of refusals) {
        const [answer] = await both(`refuses ${JSON.stringify(r)}`, refused(bad.id, r));
        expect(answer, JSON.stringify(r)).not.toBe('no refusal');
        await both(`previews no ${JSON.stringify(r)}`, (e) => e.previewStep(bad.id, r as StepInput));
      }

      // Times the clocks skipped, until their rows are excluded.
      const skipped = [
        'Time,Rate',
        '2026-03-29 00:30:00,1',
        '2026-03-29 01:00:00,2',
        '2026-03-29 01:59:59,3',
        '2026-03-29 02:00:00,4',
      ];
      const [jump] = await both('a log through the spring', load(skipped, 'jump.csv'));
      const jumpStep = local(await columnOf(jump.id, 'Time'), 'Europe/London');
      await both('refuses skipped times', refused(jump.id, jumpStep));
      await both('previews no skipped times', (e) => e.previewStep(jump.id, jumpStep as StepInput));
      await both(
        'exclude them',
        decide({ kind: 'exclude_rows', datasetId: jump.id, rows: [1, 2], reason: 'Clock not yet changed' }),
      );
      await both('previews the rest', (e) => e.previewStep(jump.id, jumpStep as StepInput));
      await both('reads the rest', apply(jump.id, jumpStep));
      await both('the rows the spring left', rows(jump.id, 'working'));

      // Times outside the registry's years, or outside the years a fixed offset can read.
      const [old] = await both(
        'an old log',
        load(['Time,Rate', '1969-12-31 18:59:59,1', '1969-12-31 19:00:00,2'], 'old.csv'),
      );
      const oldTime = await columnOf(old.id, 'Time');
      await both('refuses times before the registry', refused(old.id, local(oldTime, 'America/Chicago')));
      await both('previews no times before the registry', (e) =>
        e.previewStep(old.id, local(oldTime, 'America/Chicago') as StepInput),
      );
      await both('previews them at a fixed offset', (e) =>
        e.previewStep(old.id, local(oldTime, 'UTC-06:00') as StepInput),
      );
      const [far] = await both(
        'a log of far years',
        load(['Time,Rate', '0001-01-01 05:00:00,1', '9999-12-31 23:00:00,2'], 'far.csv'),
      );
      await both('the far schema', (e) => e.getSchema(far.id));
      const farTime = await columnOf(far.id, 'Time');
      for (const zone of ['UTC+14:00', 'UTC-12:00', 'Europe/London', 'UTC+00:00']) {
        await both(`reads far years at ${zone}`, refused(far.id, local(farTime, zone)));
      }

      // Times already instants: set so by the user, carrying their offset, or some of each.
      const [set] = await both('a UTC log', load(['Time,Rate', '2026-10-25 01:30:00,1'], 'set.csv'));
      const setTime = await columnOf(set.id, 'Time');
      await both(
        'set its zone',
        decide({
          kind: 'override_detection',
          datasetId: set.id,
          columnId: setTime,
          property: 'timezone',
          value: 'utc',
          reason: 'Logger runs on UTC',
        }),
      );
      await both('refuses times set to UTC', refused(set.id, local(setTime, 'Europe/London')));
      const kept: [string, string[]][] = [
        ['zoned.csv', ['Time,Rate', '2026-10-25T01:30:00Z,1', '2026-10-25T01:30:00+01:00,2']],
        ['mixed.csv', ['Time,Rate', '2026-10-25T01:30:00Z,1', '2026-10-25 01:30:00,2']],
      ];
      for (const [name, lines] of kept) {
        const [k] = await both(`import ${name}`, load(lines, name));
        await both(`${name} schema`, (e) => e.getSchema(k.id));
        const t = await columnOf(k.id, 'Time');
        await both(`refuses ${name}`, refused(k.id, local(t, 'Europe/London')));
        await both(`previews no ${name}`, (e) => e.previewStep(k.id, local(t, 'Europe/London') as StepInput));
      }
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 240_000);

  it('reads SCADA exports as the TypeScript engine does: Unix times, quality codes, checks, overrides, edits and refusals', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const file = (lines: string[], name: string) => ({
      kind: 'bytes' as const,
      bytes: new TextEncoder().encode(`${lines.join('\n')}\n`),
      name,
    });
    const load = (lines: string[], name: string) => async (e: EngineClient) =>
      e.awaitJob<DatasetSummary>(await e.importFile(file(lines, name)));
    const columnOf = async (datasetId: string, name: string) => {
      const id = (await lite.getSchema(datasetId)).columns.find((c) => c.name === name)?.id;
      if (id === undefined) throw new Error(`${datasetId} has no column ${name}.`);
      return id;
    };
    const checks = (datasetId: string) => async (e: EngineClient) =>
      (await e.awaitJob<CheckSummary>(await e.runChecks(datasetId))).issues;
    const decide = (d: unknown) => async (e: EngineClient) => (await e.decide(d as Decision)).map(content);
    const override = (datasetId: string, columnId: string, property: string, value: unknown) =>
      decide({ kind: 'override_detection', datasetId, columnId, property, value, reason: 'As the SCADA manual says' });
    const edit = (datasetId: string, rowId: number, columnId: string, text: string) =>
      decide({ kind: 'edit_cell', datasetId, rowId, columnId, value: { text }, reason: 'Operator log' });
    const found = new Map<string, string>();
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'SCADA', profile: { ...PROFILE } });
      // A flow tag exported with Unix seconds and OPC DA quality codes: good, a substatus of each
      // level, a code whose substatus has no name, and more bad codes than a check's detail names.
      const seconds = [
        'Tag,t_stamp,Value,Quality',
        'FT-101,1782864000,41.2,192',
        'FT-101,1782864060,41.5,24',
        'FT-101,1782864120,,68',
        'FT-101,1782864180,42.0,216',
        'FT-101,1782864240,41.9,0',
        'FT-101,1782864300,41.7,193',
        'FT-101,1782864360,41.6,84',
        'FT-101,1782864420,41.4,28',
        'FT-101,1782864480,41.3,72',
        'FT-101,1782864540,41.1,8',
        'FT-101,,41.0,192',
      ];
      // A pressure tag exported with Unix milliseconds and OPC UA status words, as written.
      const millis = [
        'Tag,Time,Value,Status',
        'PT-201,1782864000000,12.5,Good',
        'PT-201,1782864000250,12.6,BadCommunicationError',
        'PT-201,1782864001500,12.4,Uncertain_LastUsableValue',
        'PT-201,1782864002000,12.7,GoodLocalOverride',
        'PT-201,1782864003000,12.8,good',
        'PT-201,1782864004000,12.9,UNCERTAIN',
        'PT-201,1782864005000,,Bad',
        'PT-201,1782864006000,13.0,',
      ];
      // Columns that are not read as Unix times or qualities: whole numbers before 1990, seconds
      // mixed with milliseconds, a fraction, a unit, no time word, serial dates; a quality code
      // with no level, quality codes none of them good, a status that is not a quality word, a
      // quality with a unit, a word that only starts as one. The last column is milliseconds.
      const edges = [
        'timestamp,epoch,t_stamp,Time (s),Count,Date,Quality,Status,Quality (%),statuscode,unix',
        '315532800,1782864000,1782864000.5,1782864000,1782864000,46000,128,Good,192,Goodness,4102444799999',
        '315619200,1782864000000,1782864060,1782864060,1782864060,46001,192,Running,192,Good,631152000000',
      ];
      const codes = ['Sample,Quality,Flag', 'S1,0,192', 'S2,24,300', 'S3,68,0'];
      const sources: [string[], string][] = [
        [seconds, 'flow.csv'],
        [millis, 'pressure.csv'],
        [edges, 'edges.csv'],
        [codes, 'codes.csv'],
      ];
      const read: Record<string, string[]> = {};
      for (const [lines, name] of sources) {
        const [preview] = await both(`preview ${name}`, (e) => e.sniff(file(lines, name)));
        read[name] = preview.columns.map(
          (c) => `${c.name}: ${c.type.value} ${c.role.value}${c.dateFormat ? ` ${c.dateFormat.value}` : ''}`,
        );
      }
      expect(read['flow.csv']).toEqual([
        'Tag: string id',
        't_stamp: datetime time unix-s',
        'Value: number measure',
        'Quality: integer quality',
      ]);
      expect(read['pressure.csv']).toEqual([
        'Tag: string id',
        'Time: datetime time unix-ms',
        'Value: number measure',
        'Status: string quality',
      ]);
      expect((read['edges.csv'] ?? []).filter((c) => / (unix|quality)/.test(c))).toEqual([
        'unix: datetime time unix-ms',
      ]);
      const [flow] = await both('import flow.csv', load(seconds, 'flow.csv'));
      const [pressure] = await both('import pressure.csv', load(millis, 'pressure.csv'));
      const [edge] = await both('import edges.csv', load(edges, 'edges.csv'));
      const [code] = await both('import codes.csv', load(codes, 'codes.csv'));
      for (const d of [flow, pressure, edge, code]) {
        await both(`checks of ${d.name}`, checks(d.id));
        await sameDataset(nat.client, lite, d.id, d.name, found);
      }

      // Overrides: a column made a quality, numbers read as Unix times, a date that is only a
      // date at midnight UTC, and the formats and roles the engines do not have.
      const [count, stamp, unix, epoch, flag] = [
        await columnOf(edge.id, 'Count'),
        await columnOf(edge.id, 'Time'),
        await columnOf(edge.id, 'unix'),
        await columnOf(edge.id, 'epoch'),
        await columnOf(code.id, 'Flag'),
      ];
      const changes: [string, string, string, unknown][] = [
        [edge.id, count, 'role', 'quality'],
        [code.id, flag, 'role', 'quality'],
        [edge.id, stamp, 'type', 'datetime'],
        [edge.id, stamp, 'dateFormat', 'unix-s'],
        [edge.id, unix, 'type', 'date'],
        [edge.id, epoch, 'type', 'datetime'],
        [edge.id, epoch, 'dateFormat', 'unix-ms'],
      ];
      for (const [d, c, property, value] of changes) {
        const [made] = await both(`override ${property} of ${c} in ${d}`, override(d, c, property, value));
        expect(made, `override ${property} of ${c} in ${d}`).not.toHaveProperty('code');
        await both(`checks after the ${property} of ${c}`, checks(d));
      }
      const refusals: [string, string, string][] = [
        [stamp, 'dateFormat', 'unix-us'],
        [count, 'role', 'qualty'],
      ];
      for (const [c, property, value] of refusals) {
        const [refused] = await both(`refuses ${value}`, override(edge.id, c, property, value));
        expect(refused, `refuses ${value}`).toHaveProperty('code');
      }
      for (const d of [edge, code]) await sameDataset(nat.client, lite, d.id, d.name, found);

      // Edits: times written as Unix numbers, codes and words of each level, and what a Unix time
      // column or a quality code column cannot hold, refused alike.
      const [time, quality, value, status] = [
        await columnOf(flow.id, 't_stamp'),
        await columnOf(flow.id, 'Quality'),
        await columnOf(pressure.id, 'Value'),
        await columnOf(pressure.id, 'Status'),
      ];
      const edits: [string, number, string, string, boolean][] = [
        [flow.id, 10, time, '1782864600', true],
        [flow.id, 2, time, '2026-07-01 00:02:00', false],
        [flow.id, 3, time, '-1', true],
        [flow.id, 1, quality, '192', true],
        [flow.id, 4, quality, '130', true],
        [flow.id, 6, quality, 'Bad', false],
        [flow.id, 7, quality, '', true],
        [pressure.id, 0, status, 'Bad_SensorFailure', true],
        [pressure.id, 7, status, 'Uncertain', true],
        [pressure.id, 6, value, '12.1', true],
      ];
      for (const [d, rowId, c, text, ok] of edits) {
        const why = `edit row ${rowId} of ${c} in ${d}`;
        const [made] = await both(why, edit(d, rowId, c, text));
        if (ok) expect(made, why).not.toHaveProperty('code');
        else expect(made, why).toHaveProperty('code');
        await both(`checks after editing row ${rowId} of ${c}`, checks(d));
      }
      for (const d of [flow, pressure]) await sameDataset(nat.client, lite, d.id, d.name, found);
      expect([...found].map(([path, order]) => `${path}: ${order}`)).toEqual([]);

      // Both engines open the native engine's project file to the same state.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      const bytes = saved.bytes as Uint8Array;
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const { report, opened } = await openNatively(bytes);
      try {
        const tsReport = await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
        );
        expect(tsReport.checks.filter((c) => !c.ok)).toEqual([]);
        expect(report.checks.filter((c) => !c.ok)).toEqual([]);
        await sameState(opened.client, opener);
        await sameState(opened.client, nat.client);
      } finally {
        stopNative(opened);
        opener.close();
      }
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 240_000);

  it('holds profiles to their roles, assigns issues and records sign-offs as the TypeScript engine does', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const jane = { id: 'u_jane', name: ' Jane ', role: 'Reviewer' as const };
    const sam = { id: 'u_sam', name: 'Sam', role: 'Viewer' as const };
    const analyst = { ...PROFILE };
    /** Each dataset's stamps, without their times: each engine's clock is its own. */
    const stampsOf = async (e: EngineClient) =>
      (await e.getProject()).datasets.map((d) => d.signOffs.map(({ at: _at, ...rest }) => rest));
    const as = (profile: typeof jane | typeof sam | typeof analyst) => async (e: EngineClient) => {
      await e.setProfile(profile);
      return (await e.getProject()).user;
    };
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Review', profile: { ...PROFILE } });
      const file = { kind: 'path' as const, path: fixturePath('csv_well_daily_golden.csv') };
      const [ds] = await both('import', async (e) => e.awaitJob<DatasetSummary>(await e.importFile(file)));
      const [issues] = await both('checks', async (e) => {
        await e.awaitJob(await e.runChecks(ds.id));
        return (await e.listIssues({ datasetId: ds.id, limit: 1000 })).items;
      });
      const issue = issues[0] as Issue;
      const pressure = (await lite.getSchema(ds.id)).columns.find((c) => c.name === 'Pressure')?.id ?? '';
      const edit = {
        kind: 'edit_cell',
        datasetId: ds.id,
        rowId: 0,
        columnId: pressure,
        value: { text: '1860.5' },
        reason: 'Re-read',
      } as Decision;
      const assign = (assignee: unknown, reason = 'Owns the logger') =>
        ({ kind: 'assign_issue', issueId: issue.id, assignee, reason }) as unknown as Decision;
      const signOff = (status: unknown, datasetId = ds.id, reason = 'Checked against the field sheets') =>
        ({ kind: 'sign_off', datasetId, status, reason }) as unknown as Decision;

      await both('a Reviewer', as(jane));
      const refusals: [string, (e: EngineClient) => Promise<unknown>][] = [
        ['an edit', (e: EngineClient) => e.decide(edit)],
        ['a check run', (e: EngineClient) => e.runChecks(ds.id)],
        ['an export', (e: EngineClient) => e.exportData({ datasetId: ds.id, profile: 'csv' })],
        ['an import', (e: EngineClient) => e.importFile(file)],
        [
          'a step',
          (e: EngineClient) =>
            e.applyStep(ds.id, { kind: 'filter', predicate: { combinator: 'all', conditions: [] } } as never, 'Narrow'),
        ],
        ['a step removal', (e: EngineClient) => e.removeStep(ds.id, 's1', 'Gone')],
        [
          'a rule-pack',
          (e: EngineClient) =>
            e.installRulePack({ kind: 'bytes', bytes: new Uint8Array(), name: 'p.twrules' }, 'Policy'),
        ],
        ['a mapping template', (e: EngineClient) => e.saveMappingTemplate({ datasetId: ds.id, name: 'Wells' })],
        ['a template deletion', (e: EngineClient) => e.deleteMappingTemplate('mt_x')],
        ['a recipe', (e: EngineClient) => e.saveRecipe({ datasetId: ds.id, name: 'Monthly', export: null })],
        [
          'a project area',
          (e: EngineClient) => e.decide({ kind: 'set_project_area', bbox: [0, 50, 2, 52], reason: 'North Sea' }),
        ],
        ['a revert', (e: EngineClient) => e.decide({ kind: 'revert', seq: 1, reason: 'Undo' })],
        ['a new project', (e: EngineClient) => e.newProject({ name: 'Mine', profile: jane })],
      ];
      for (const [what, run] of refusals) await both(`refuses ${what}`, run);
      await both('a comment', async (e) =>
        (await e.decide({ kind: 'comment_issue', issueId: issue.id, text: 'Please confirm.' })).map(content),
      );
      await both('an assignment', async (e) => (await e.decide(assign(' Prasad '))).map(content));
      for (const bad of ['Prasad', '', 'x'.repeat(101), 7, undefined]) {
        await both(`refuses the assignee ${JSON.stringify(bad)}`, (e) => e.decide(assign(bad)));
      }
      await both('refuses an assignment without a reason', (e) => e.decide(assign('Sam', ' ')));
      await both('an unassignment', async (e) => (await e.decide(assign(null, 'Not his'))).map(content));
      await both('refuses unassigning no one', (e) => e.decide(assign(null)));
      await both('assigns again', async (e) => (await e.decide(assign('Sam'))).map(content));
      for (const bad of ['done', 1, undefined]) {
        await both(`refuses the status ${JSON.stringify(bad)}`, (e) => e.decide(signOff(bad)));
      }
      await both('refuses a sign-off of a dataset that is not there', (e) => e.decide(signOff('approved', 'd9')));
      await both('a sign-off', async (e) => (await e.decide(signOff('approved'))).map(content));
      await both('the stamps', stampsOf);
      await both('the assignee', async (e) =>
        (await e.listIssues({ datasetId: ds.id, limit: 1000 })).items.map((i) => i.assignee),
      );
      await both('saves as the Reviewer', async (e) => {
        const saved = await e.awaitJob<SaveResult>(await e.saveProject());
        return (JSON.parse(readZip(saved.bytes as Uint8Array).readText('manifest.json')) as { savedBy: string })
          .savedBy;
      });

      await both('a Viewer', as(sam));
      await both("refuses a Viewer's comment", (e) =>
        e.decide({ kind: 'comment_issue', issueId: issue.id, text: 'Hi' }),
      );
      await both("refuses a Viewer's sign-off", (e) => e.decide(signOff('approved')));
      await both("refuses a Viewer's save", (e) => e.saveProject());
      await both('refuses an incomplete profile', (e) =>
        e.setProfile({ id: 'u_x', name: 'X', role: 'Admin' } as never),
      );

      await both('the Analyst', as(analyst));
      await both("refuses the Analyst's sign-off", (e) => e.decide(signOff('approved')));
      await both('an edit after the sign-off', async (e) => (await e.decide(edit)).map(content));
      await both('the superseded stamp', stampsOf);
      const nulls = { kind: 'path' as const, path: fixturePath('csv_null_markers.csv') };
      const [other] = await both('another import', async (e) => e.awaitJob<DatasetSummary>(await e.importFile(nulls)));
      await both('the Reviewer again', as(jane));
      await both('refuses a sign-off before checks', (e) => e.decide(signOff('approved', other.id)));
      await both('requests changes', async (e) =>
        (await e.decide(signOff('changes_requested', ds.id, 'The edit needs a source'))).map(content),
      );
      await both('the analyst exports', as(analyst));
      const [x] = await both('the export states the sign-off', async (e) => {
        const r = await e.awaitJob<ExportResult>(await e.exportData({ datasetId: ds.id, profile: 'csv' }));
        const readme = readZip(r.bytes as Uint8Array).readText('README.txt');
        // The time is each engine's clock's; the rest of the stamp is not.
        const { at: _at, ...signOff } = r.manifest.signOff ?? { at: '' };
        const lines = readme
          .split('\n')
          .filter((l) => l.startsWith('SIGN-OFF'))
          .map((l) => l.replace(/ at \S+, entry/, ' at <time>, entry'));
        return { signOff, lines };
      });
      expect(x.lines[0]).toMatch(
        /^SIGN-OFF: changes requested by Jane \(Reviewer\) at .+, entry \d+; the dataset has not changed since$/,
      );

      // Both engines open each engine's project file to the same stamps and assignees.
      for (const [from, engine] of [
        ['native', nat.client],
        ['TypeScript', lite],
      ] as const) {
        const saved = await engine.awaitJob<SaveResult>(await engine.saveProject());
        const bytes = saved.bytes as Uint8Array;
        const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
        const { report, opened } = await openNatively(bytes);
        try {
          const tsReport = await opener.awaitJob<ProjectOpenReport>(
            await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
          );
          expect(
            tsReport.checks.filter((c) => !c.ok),
            from,
          ).toEqual([]);
          expect(
            report.checks.filter((c) => !c.ok),
            from,
          ).toEqual([]);
          await sameState(opened.client, opener);
          expect(await stampsOf(opened.client), from).toEqual(await stampsOf(engine));
          expect(await stampsOf(opener), from).toEqual(await stampsOf(engine));
          const assignees = async (e: EngineClient) =>
            (await e.listIssues({ datasetId: ds.id, limit: 1000 })).items.map((i) => [i.id, i.assignee]);
          expect(await assignees(opened.client), from).toEqual(await assignees(engine));
          expect(await assignees(opener), from).toEqual(await assignees(engine));
        } finally {
          stopNative(opened);
          opener.close();
        }
      }
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 120_000);

  it('keeps contracts, runs packs only where their conventions agree and refuses mixing as the TypeScript engine does', async () => {
    const acme = publisherKey();
    const policyText = JSON.stringify({
      format: 'tracewell-policy',
      formatVersion: '0.1',
      trustedKeys: [{ name: 'ACME', publicKey: acme.publicKey }],
      lockedVersions: {},
    });
    const dir = mkdtempSync(join(tmpdir(), 'tw-policy-'));
    const policyPath = join(dir, 'tracewell-policy.json');
    writeFileSync(policyPath, policyText);
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad', '--policy', policyPath]);
    const lite = engineWithPolicy(parsePolicy(policyText));
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const decide = (d: unknown) => async (e: EngineClient) => (await e.decide(d as Decision)).map(content);
    const checked = async (e: EngineClient, datasetId: string) => {
      const run = await e.awaitJob<CheckSummary>(await e.runChecks(datasetId));
      const issues = (await e.listIssues({ datasetId, limit: 1000 })).items.map((i) => {
        const { id: _id, firstSeenSeq: _f, lastCheckedSeq: _l, ...rest } = i;
        return rest;
      });
      return { packs: run.packs, byRule: run.byRule, issues };
    };
    const issues = (datasetId: string) => async (e: EngineClient) =>
      (await e.listIssues({ datasetId, limit: 1000 })).items.map((i) => {
        const { id: _id, firstSeenSeq: _f, lastCheckedSeq: _l, ...rest } = i;
        return rest;
      });
    const SI = { ...NO_CONVENTIONS, standardConditions: 'std-15C-101.325kPa', energyUnit: 'GJ' };
    const GSA = {
      ...NO_CONVENTIONS,
      standardConditions: 'std-60F-14.696psia',
      energyUnit: 'MMBtu',
      tonneToEnergy: { factor: 52, unit: 'MMBtu/t', source: ' GSA clause 12.3 ' },
    };
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Contracts', profile: { ...PROFILE } });
      const csv = { kind: 'path' as const, path: fixturePath('csv_null_markers.csv') };
      const [ds] = await both('import', async (e) => e.awaitJob<DatasetSummary>(await e.importFile(csv)));
      const [other] = await both('a second import', async (e) => e.awaitJob<DatasetSummary>(await e.importFile(csv)));
      await both('project conventions', decide({ kind: 'set_conventions', conventions: SI, reason: 'Group basis' }));
      // A pack at 15 °C, another at 60 °F with a tonne factor, and one that states none.
      const at15 = { ...PACK, conventions: { ...NO_CONVENTIONS, standardConditions: 'std-15C-101.325kPa' } };
      const at60 = {
        ...PACK,
        id: 'acme.gsa',
        rules: [{ ...PACK.rules[0], id: 'ACME-002' }],
        conventions: { ...GSA, energyUnit: null, tonneToEnergy: { factor: 52, unit: 'MMBtu/t', source: 'Any text' } },
      };
      for (const [name, pack] of [
        ['acme', at15],
        ['gsa', at60],
      ] as const) {
        await both(`install ${name}`, async (e) =>
          (
            await e.installRulePack(
              {
                kind: 'bytes',
                bytes: new TextEncoder().encode(signPack(pack, acme.privateKey, 'ACME Ltd')),
                name: `${name}.twrules`,
              },
              'Reporting standard',
            )
          ).map(content),
        );
      }
      await both('listed packs', (e) => e.listRulePacks());
      await both('checked under the project', (e) => checked(e, ds.id));
      await both('the other checked', (e) => checked(e, other.id));
      await both(
        'a contract',
        decide({ kind: 'set_contract', name: ' Buyer A GSA ', conventions: GSA, reason: 'Buyer A agreement' }),
      );
      await both(
        'a second contract',
        decide({ kind: 'set_contract', name: 'Group', conventions: SI, reason: 'Group terms' }),
      );
      await both(
        'placed under it',
        decide({ kind: 'assign_contract', datasetId: ds.id, contract: 'Buyer A GSA', reason: 'Metered for Buyer A' }),
      );
      await both('issues under the contract', issues(ds.id));
      await both('the other unchanged', issues(other.id));
      await both('checked under the contract', (e) => checked(e, ds.id));
      await both(
        'contract changed',
        decide({
          kind: 'set_contract',
          name: 'Buyer A GSA',
          conventions: { ...GSA, tonneToEnergy: null },
          reason: 'Factor withdrawn',
        }),
      );
      await both('issues after the change', issues(ds.id));
      await both(
        'project conventions changed',
        decide({ kind: 'set_conventions', conventions: GSA, reason: 'Now at 60 °F' }),
      );
      await both('the other after the change', issues(other.id));
      await both('summary', async (e) => {
        const p = await e.getProject();
        return {
          conventions: p.conventions,
          contracts: p.contracts,
          datasets: p.datasets.map((d) => [d.id, d.contract]),
        };
      });
      await both('export', async (e) => {
        const r = await e.awaitJob<ExportResult>(await e.exportData({ datasetId: ds.id, profile: 'csv' }));
        const readme = readZip(r.bytes as Uint8Array).readText('README.txt');
        return {
          conventions: r.manifest.conventions,
          packs: r.manifest.rulePacks,
          readme: readme.split('\n').filter((l) => l.startsWith('CONVENTIONS')),
        };
      });
      const refusals: unknown[] = [
        { kind: 'set_contract', name: ' ', conventions: GSA, reason: 'x x x' },
        { kind: 'set_contract', name: 5, conventions: GSA, reason: 'x x x' },
        { kind: 'set_contract', name: 'x'.repeat(81), conventions: GSA, reason: 'x x x' },
        { kind: 'set_contract', name: 'Bad', conventions: { ...GSA, energyUnit: 'therm' }, reason: 'x x x' },
        { kind: 'set_contract', name: 'Bad', reason: 'x x x' },
        { kind: 'set_contract', name: 'Group', conventions: SI, reason: 'x x x' },
        { kind: 'set_contract', name: 'Buyer A GSA', conventions: null, reason: 'x x x' },
        { kind: 'set_contract', name: 'Nobody', conventions: null, reason: 'x x x' },
        { kind: 'set_contract', name: 'C', conventions: GSA, reason: ' ' },
        { kind: 'assign_contract', datasetId: ds.id, contract: 'Nobody', reason: 'x x x' },
        { kind: 'assign_contract', datasetId: ds.id, contract: 7, reason: 'x x x' },
        { kind: 'assign_contract', datasetId: ds.id, reason: 'x x x' },
        { kind: 'assign_contract', datasetId: ds.id, contract: 'Buyer A GSA', reason: 'x x x' },
        { kind: 'assign_contract', datasetId: other.id, contract: null, reason: 'x x x' },
        { kind: 'assign_contract', datasetId: 'd9', contract: null, reason: 'x x x' },
      ];
      for (const r of refusals) await both(`refuses ${JSON.stringify(r)}`, decide(r));
      // Reverts: the contract that added a dataset's contract cannot go while the dataset is under it.
      const log = await allAudit(lite);
      const added = log.find((e) => e.action === 'contract.set' && e.old === null)?.seq ?? 0;
      const placed = log.find((e) => e.action === 'dataset.contract')?.seq ?? 0;
      await both('refuses reverting the contract', decide({ kind: 'revert', seq: added, reason: 'Not signed' }));
      await both('revert the placing', decide({ kind: 'revert', seq: placed, reason: 'Group metering' }));
      await both('issues back under the project', issues(ds.id));
      await both('revert the contract', decide({ kind: 'revert', seq: added, reason: 'Not signed' }));
      await both('the contracts left', async (e) => (await e.getProject()).contracts);
      await both(
        'remove a contract',
        decide({ kind: 'set_contract', name: 'Group', conventions: null, reason: 'Ended' }),
      );

      // Mixing standard conditions in one calculation is refused.
      const schema = await lite.getSchema(ds.id);
      const col = (name: string) => schema.columns.find((c) => c.name === name)?.id ?? '';
      await both(
        'oil read at 15 °C',
        decide({
          kind: 'override_detection',
          datasetId: ds.id,
          columnId: col('Oil'),
          property: 'unit',
          value: 'Sm3/d',
          reason: 'Metered at standard conditions',
        }),
      );
      const ratio = {
        kind: 'calculate',
        name: 'Ratio',
        expression: { op: 'divide', left: { column: col('Gas') }, right: { column: col('Oil') } },
      };
      await both('previews no mixed calculation', (e) => e.previewStep(ds.id, ratio as StepInput));
      await both('refuses a mixed calculation', (e) => e.applyStep(ds.id, ratio as StepInput, 'Ratio'));

      // Each engine opens the native engine's project file to the same contracts and issues.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      await lite.awaitJob<SaveResult>(await lite.saveProject());
      const bytes = saved.bytes as Uint8Array;
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const { report, opened } = await openNatively(bytes);
      try {
        const theirs = await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
        );
        expect(theirs.checks.filter((k) => !k.ok)).toEqual([]);
        expect(report.checks.filter((k) => !k.ok)).toEqual([]);
        expect((await opened.client.getProject()).contracts).toEqual((await opener.getProject()).contracts);
        expect(await issues(ds.id)(opened.client)).toEqual(await issues(ds.id)(opener));
      } finally {
        stopNative(opened);
        opener.close();
      }
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it('places datasets at sites and assets as the TypeScript engine does: entries, summaries, refusals, roles, reverts and project files', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const decide = (d: unknown) => async (e: EngineClient) => (await e.decide(d as Decision)).map(content);
    const places = async (e: EngineClient) => (await e.getProject()).datasets.map((d) => [d.id, d.place]);
    const place = (datasetId: string, site: unknown, asset: unknown, reason = 'Metered there') => ({
      kind: 'place_dataset',
      datasetId,
      site,
      asset,
      reason,
    });
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Sites', profile: { ...PROFILE } });
      const csv = { kind: 'path' as const, path: fixturePath('csv_well_daily_golden.csv') };
      const [ds] = await both('import', async (e) => e.awaitJob<DatasetSummary>(await e.importFile(csv)));
      const [other] = await both('a second import', async (e) => e.awaitJob<DatasetSummary>(await e.importFile(csv)));
      await both('at no site at first', places);
      const [[atWell]] = await both('at an asset', decide(place(ds.id, ' North Field ', ' Well NF-7 ')));
      expect(atWell).toMatchObject({
        action: 'dataset.place',
        target: { datasetId: ds.id },
        old: null,
        new: { site: 'North Field', asset: 'Well NF-7' },
      });
      await both('refuses the same place', decide(place(ds.id, 'North Field', 'Well NF-7')));
      await both('refuses no site where there is none', decide(place(other.id, null, null)));
      const refusals: unknown[] = [
        place(other.id, ' ', null),
        place(other.id, 5, null),
        { kind: 'place_dataset', datasetId: other.id, asset: null, reason: 'x x x' },
        place(other.id, 'x'.repeat(81), null),
        // 41 characters of two UTF-16 code units each: 82, over the limit of 80.
        place(other.id, '\u{1F6E2}'.repeat(41), null),
        place(other.id, 'North Field', ' '),
        place(other.id, 'North Field', 7),
        { kind: 'place_dataset', datasetId: other.id, site: 'North Field', reason: 'x x x' },
        place(other.id, 'North Field', 'x'.repeat(81)),
        place(other.id, null, 'Well NF-7'),
        { kind: 'place_dataset', datasetId: other.id, site: null, reason: 'x x x' },
        place('d9', 'North Field', null),
        place(other.id, 'North Field', null, ' '),
      ];
      for (const r of refusals) await both(`refuses ${JSON.stringify(r)}`, decide(r));
      await both('at the site itself', decide(place(other.id, 'North Field', null)));
      await both('a name of 80 code units', decide(place(other.id, '\u{1F6E2}'.repeat(40), 'Train 1')));
      await both('moved within the site', decide(place(other.id, 'North Field', 'Train 1')));
      await both('the places', places);

      // A Reviewer may not place a dataset.
      const as = (profile: UserProfile) => async (e: EngineClient) => {
        await e.setProfile(profile);
        return (await e.getProject()).user;
      };
      await both('a Reviewer', as({ id: 'u_jane', name: 'Jane', role: 'Reviewer' }));
      await both('refuses a Reviewer', decide(place(ds.id, 'South Field', null)));
      await both('the Analyst again', as({ ...PROFILE }));

      // A revert puts the dataset back where it was; it changes no value.
      const log = await allAudit(lite);
      const first = log.find((e) => e.action === 'dataset.place' && e.target.datasetId === ds.id)?.seq ?? 0;
      await both('revert the placing', decide({ kind: 'revert', seq: first, reason: 'Wrong field' }));
      await both('back at no site', places);
      await both('refuses a second revert', decide({ kind: 'revert', seq: first, reason: 'Wrong field' }));
      await both('placed again', decide(place(ds.id, 'South Field', null)));

      // Each engine opens the other's project file to the same places.
      for (const [from, engine] of [
        ['native', nat.client],
        ['TypeScript', lite],
      ] as const) {
        const saved = await engine.awaitJob<SaveResult>(await engine.saveProject());
        const bytes = saved.bytes as Uint8Array;
        const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
        const { report, opened } = await openNatively(bytes);
        try {
          const theirs = await opener.awaitJob<ProjectOpenReport>(
            await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
          );
          expect(
            theirs.checks.filter((k) => !k.ok),
            from,
          ).toEqual([]);
          expect(
            report.checks.filter((k) => !k.ok),
            from,
          ).toEqual([]);
          expect(await places(opened.client), from).toEqual(await places(engine));
          expect(await places(opener), from).toEqual(await places(engine));
        } finally {
          stopNative(opened);
          opener.close();
        }
      }
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 120_000);

  it('verifies, installs, runs, saves and reopens signed rule-packs as the TypeScript engine does', async () => {
    const acme = publisherKey();
    const policyText = JSON.stringify({
      format: 'tracewell-policy',
      formatVersion: '0.1',
      trustedKeys: [{ name: 'ACME', publicKey: acme.publicKey }],
      lockedVersions: { 'acme.locked': '2.0.0' },
    });
    const dir = mkdtempSync(join(tmpdir(), 'tw-policy-'));
    const policyPath = join(dir, 'tracewell-policy.json');
    writeFileSync(policyPath, policyText);
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad', '--policy', policyPath]);
    const lite = engineWithPolicy(parsePolicy(policyText));
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const file = (bytes: string | Uint8Array) => ({
      kind: 'bytes' as const,
      bytes: typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes,
      name: 'pack.twrules',
    });
    const signed = (pack: unknown, key = acme.privateKey) => signPack(pack, key, ' ACME Ltd ');
    const install = (e: EngineClient, bytes: string | Uint8Array, reason = 'Methane reporting standard MR-7') =>
      e.installRulePack(file(bytes), reason);
    const checked = async (e: EngineClient, datasetId: string) => {
      const run = await e.awaitJob<CheckSummary>(await e.runChecks(datasetId));
      const issues = (await e.listIssues({ datasetId, limit: 1000 })).items;
      return { packs: run.packs, bySeverity: run.bySeverity, byRule: run.byRule, issues };
    };
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Rule-packs', profile: { ...PROFILE } });
      const csv = { kind: 'path' as const, path: fixturePath('csv_null_markers.csv') };
      const [ds] = await both('import', async (e) => e.awaitJob<DatasetSummary>(await e.importFile(csv)));
      await both('checked with the built-in packs', (e) => checked(e, ds.id));
      const good = signed(PACK);
      const envelope = JSON.parse(good) as Record<string, unknown>;
      const rule = PACK.rules[0];
      const refused: [string, string | Uint8Array][] = [
        ['text that is not JSON', 'not json'],
        ['bytes that are not UTF-8', new Uint8Array([0xff, 0xfe])],
        ['another format version', JSON.stringify({ ...envelope, formatVersion: '0.2' })],
        ['a file without its signature', JSON.stringify({ ...envelope, signature: 1 })],
        ['an unknown check', signed({ ...PACK, rules: [{ ...rule, check: { kind: 'no_such_check' } }] })],
        [
          'a quality level the source-quality check does not have',
          signed({ ...PACK, rules: [{ ...rule, check: { kind: 'source_quality', level: 'good' } }] }),
        ],
        ['a system rule', signed({ ...PACK, rules: [{ ...rule, check: { kind: 'system' } }] })],
        ['an empty selector', signed({ ...PACK, rules: [{ ...rule, appliesTo: {} }] })],
        [
          'a quantity no unit measures',
          signed({ ...PACK, rules: [{ ...rule, appliesTo: { quantities: ['pressure_abs', 'viscosity'] } }] }),
        ],
        [
          'a window that is not whole',
          signed({ ...PACK, rules: [{ ...rule, check: { kind: 'spike', window: 1.5, k: 3 } }] }),
        ],
        [
          'a sampling plan whose sizes are out of order',
          signed({
            ...PACK,
            rules: [
              {
                ...rule,
                appliesTo: { dataset: true },
                check: {
                  kind: 'site_sampling',
                  minimums: [
                    { sites: 100, percent: 10 },
                    { sites: 9, percent: 10 },
                  ],
                },
              },
            ],
          }),
        ],
        [
          'a sampling plan of more than all the sites',
          signed({
            ...PACK,
            rules: [
              {
                ...rule,
                appliesTo: { dataset: true },
                check: { kind: 'site_sampling', minimums: [{ sites: 9, percent: 101 }] },
              },
            ],
          }),
        ],
        [
          'a follow-up after a single visit',
          signed({
            ...PACK,
            rules: [{ ...rule, appliesTo: { dataset: true }, check: { kind: 'site_follow_up', minVisits: 1 } }],
          }),
        ],
        ['a member the format does not have', signed({ ...PACK, extra: true })],
        ['a repeated rule', signed({ ...PACK, rules: [rule, rule] })],
        ['a built-in pack ID', signed({ ...PACK, id: 'tracewell.system' })],
        ['the ID of the built-in OGMP pack', signed({ ...PACK, id: 'tracewell.ogmp' })],
        ['a rule ID of the built-in OGMP pack', signed({ ...PACK, rules: [{ ...rule, id: 'TW-OGMP-003' }] })],
        ['a version the policy does not allow', signed({ ...PACK, id: 'acme.locked' })],
        ['a publisher the policy does not trust', signed(PACK, publisherKey().privateKey)],
        ['a pack changed after signing', JSON.stringify({ ...envelope, pack: { ...PACK, title: 'Changed' } })],
        ['a rule ID of a built-in pack', signed({ ...PACK, rules: [{ ...rule, id: 'TW-DQ-001' }] })],
      ];
      for (const [what, bytes] of refused) await both(`refuses ${what}`, (e) => install(e, bytes));
      await both('refuses an install without a reason', (e) => install(e, good, ' '));
      const [installed] = await both('installs', async (e) => (await install(e, good)).map(content));
      expect(installed[0]).toMatchObject({ action: 'rulepack.install', old: null, new: { publisher: 'ACME Ltd' } });
      await both('lists the installed pack', async (e) => (await e.getProject()).installedPacks);
      await both('lists its rules', (e) => e.listRulePacks());
      await both('refuses the same version again', (e) => install(e, good));
      await both('refuses a rule ID of an installed pack', (e) => install(e, signed({ ...PACK, id: 'acme.other' })));
      const [first] = await both('checks with the installed pack', (e) => checked(e, ds.id));
      expect(first.packs.map((p) => `${p.id} ${p.version}`)).toEqual([
        'tracewell.generic-dq 0.3.0',
        'tracewell.system 0.2.0',
        'acme.methane 1.0.0',
      ]);
      expect(first.issues.some((i) => i.ruleId === 'ACME-001' && i.title === 'Measured value present')).toBe(true);
      const newer = signed({ ...PACK, version: '1.1.0', rules: [{ ...rule, severity: 'warning' }] });
      await both('installs a newer version', async (e) => (await install(e, newer, 'MR-7 revision 2')).map(content));
      await both('checks with the newer version', (e) => checked(e, ds.id));
      // A rule can apply to every quantity the units measure, of the latest unit release too.
      const quantities = [...new Set(allUnits().map((u) => u.quantity))];
      expect(quantities).toEqual(expect.arrayContaining(['calorific_mass', 'molar_mass', 'fraction_rate']));
      const wide = signed({
        ...PACK,
        id: 'acme.units',
        rules: [{ ...rule, id: 'ACME-002', appliesTo: { quantities } }],
      });
      const [units] = await both('installs a pack for every quantity', async (e) =>
        (await install(e, wide)).map(content),
      );
      expect(units[0]).toMatchObject({ action: 'rulepack.install' });
      const [all] = await both('checks with a rule for every quantity', (e) => checked(e, ds.id));
      expect(all.issues.some((i) => i.ruleId === 'ACME-002')).toBe(true);

      // The native engine reads its policy file at each install: a policy that no longer trusts
      // the publisher refuses the next file, and one that is not a policy says so.
      writeFileSync(policyPath, JSON.stringify({ format: 'tracewell-policy', formatVersion: '0.1' }));
      await expect(install(nat.client, signed({ ...PACK, id: 'acme.third', rules: [] }))).rejects.toMatchObject({
        message: expect.stringContaining('a publisher the policy does not trust'),
      });
      writeFileSync(policyPath, '{');
      await expect(install(nat.client, good)).rejects.toMatchObject({
        message: 'The rule-pack policy is not valid: it is not JSON text.',
      });

      // Both engines open each engine's project file, without any policy, to the same packs and
      // issues: the log holds the packs, and the file every version the check runs used.
      for (const [from, engine] of [
        ['native', nat.client],
        ['TypeScript', lite],
      ] as const) {
        const saved = await engine.awaitJob<SaveResult>(await engine.saveProject());
        const bytes = saved.bytes as Uint8Array;
        const manifest = JSON.parse(readZip(bytes).readText('manifest.json')) as ProjectManifest;
        expect(
          manifest.rulePacks.map((r) => `${r.id} ${r.version}`),
          from,
        ).toEqual([
          'tracewell.generic-dq 0.3.0',
          'tracewell.system 0.2.0',
          'acme.methane 1.0.0',
          'acme.methane 1.1.0',
          'acme.units 1.0.0',
        ]);
        const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
        const { report, opened } = await openNatively(bytes);
        try {
          const tsReport = await opener.awaitJob<ProjectOpenReport>(
            await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
          );
          expect(
            tsReport.checks.filter((c) => !c.ok),
            from,
          ).toEqual([]);
          expect(
            report.checks.filter((c) => !c.ok),
            from,
          ).toEqual([]);
          await sameState(opened.client, opener);
          await sameState(opened.client, lite);
          const packs = (await lite.getProject()).installedPacks;
          expect((await opened.client.getProject()).installedPacks, from).toEqual(packs);
          expect((await opener.getProject()).installedPacks, from).toEqual(packs);
        } finally {
          stopNative(opened);
          opener.close();
        }
      }
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('runs the releases a project was saved with, and moves it to the latest, as the TypeScript engine does (D-47)', async () => {
    // A SCADA log kept in local clock time, in a project as a version before D-47 saved it.
    const maker = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    let bytes: Uint8Array;
    try {
      await maker.newProject({ name: 'Releases', profile: { ...PROFILE } });
      const csv = { kind: 'path' as const, path: fixturePath('csv_scada_local_clock.csv') };
      await maker.awaitJob<DatasetSummary>(await maker.importFile(csv));
      bytes = beforeD47((await maker.awaitJob<SaveResult>(await maker.saveProject())).bytes as Uint8Array);
    } finally {
      maker.close();
    }
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const { report, opened } = await openNatively(bytes);
    const nat = opened.client;
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    const named = (packs: readonly { id: string; version: string }[]) => packs.map((p) => `${p.id} ${p.version}`);
    const releases = async (e: EngineClient) => {
      const p = await e.getProject();
      return { builtin: named(p.builtinPacks), newer: named(p.newerBuiltinPacks), refs: p.builtinPacks };
    };
    try {
      const tsReport = await lite.awaitJob<ProjectOpenReport>(
        await lite.openProject({ kind: 'bytes', bytes, name: 'Releases.twp' }),
      );
      expect(tsReport.checks.filter((c) => !c.ok)).toEqual([]);
      expect(report.checks.filter((c) => !c.ok)).toEqual([]);
      const [first] = await both('the releases it runs', releases);
      expect(first.builtin).toEqual(['tracewell.generic-dq 0.1.0', 'tracewell.system 0.1.0']);
      expect(first.newer).toEqual(['tracewell.generic-dq 0.3.0', 'tracewell.system 0.2.0']);
      await both('lists the packs it runs', (e) => e.listRulePacks());
      const id = (await lite.getProject()).datasets[0]?.id as string;
      const checks = async (e: EngineClient) => {
        const run = await e.awaitJob<CheckSummary>(await e.runChecks(id));
        return { packs: named(run.packs), byRule: run.byRule };
      };
      const [before] = await both('checks with the first releases', checks);
      expect(before.byRule['TW-TIME-008'] ?? 0).toBe(0);

      await both('refuses an update without a reason', (e) => e.decide({ kind: 'update_rule_packs', reason: ' ' }));
      const [entries] = await both('moves to the latest releases', async (e) =>
        (await e.decide({ kind: 'update_rule_packs', reason: 'Adopt the clock-change rule' })).map(content),
      );
      expect(entries[0]).toMatchObject({ action: 'rulepack.update', target: {}, old: first.refs });
      const [latest] = await both('the releases it runs now', releases);
      expect(latest.builtin).toEqual(['tracewell.generic-dq 0.3.0', 'tracewell.system 0.2.0']);
      expect(latest.newer).toEqual([]);
      await both('refuses a second update', (e) => e.decide({ kind: 'update_rule_packs', reason: 'Again' }));
      await both('refuses to revert the update', (e) =>
        e.decide({ kind: 'revert', seq: entries[0]?.seq ?? 0, reason: 'Back to the first releases' }),
      );
      await both('lists the packs it runs now', (e) => e.listRulePacks());
      const [after] = await both('checks with the latest releases', checks);
      expect(after.packs).toEqual(['tracewell.generic-dq 0.3.0', 'tracewell.system 0.2.0']);
      expect(after.byRule['TW-TIME-008']).toBeGreaterThan(0);
      await sameState(nat, lite);
      await both('the log', async (e) => (await e.listAudit({ offset: 0, limit: 100 })).items.map(content));

      // Each engine's file keeps both releases of each built-in pack and opens in the other engine.
      for (const [from, engine] of [
        ['native', nat],
        ['TypeScript', lite],
      ] as const) {
        const saved = await engine.awaitJob<SaveResult>(await engine.saveProject());
        const savedBytes = saved.bytes as Uint8Array;
        const manifest = JSON.parse(readZip(savedBytes).readText('manifest.json')) as ProjectManifest;
        expect(named(manifest.rulePacks), from).toEqual([
          'tracewell.generic-dq 0.1.0',
          'tracewell.system 0.1.0',
          'tracewell.generic-dq 0.3.0',
          'tracewell.system 0.2.0',
        ]);
        const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
        const again = await openNatively(savedBytes);
        try {
          const theirs = await opener.awaitJob<ProjectOpenReport>(
            await opener.openProject({ kind: 'bytes', bytes: savedBytes, name: saved.fileName }),
          );
          expect(
            theirs.checks.filter((c) => !c.ok),
            from,
          ).toEqual([]);
          expect(
            again.report.checks.filter((c) => !c.ok),
            from,
          ).toEqual([]);
          expect((await releases(again.opened.client)).builtin, from).toEqual(latest.builtin);
          expect((await releases(opener)).builtin, from).toEqual(latest.builtin);
          await sameState(again.opened.client, opener);
        } finally {
          stopNative(again.opened);
          opener.close();
        }
      }
    } finally {
      stopNative(opened);
      lite.close();
    }
  }, 120_000);

  it('filters, edits and checks geometries against the project area as the TypeScript engine does', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const found = new Map<string, string>();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      orderDifferences(x, y, what, found);
      return [x as T, y as T];
    };
    const withoutTimes = (entries: AuditEntry[]) => entries.map(content);
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Area', profile: { ...PROFILE } });
      const ids: string[] = [];
      for (const name of [
        'geojson_swapped_lonlat.geojson',
        'geojson_invalid_geometries.geojson',
        'geojson_wells_points_wgs84.geojson',
      ] as const) {
        const file = { kind: 'path' as const, path: fixturePath(name) };
        const [d] = await both(`import ${name}`, async (e) => e.awaitJob<DatasetSummary>(await e.importFile(file)));
        ids.push(d.id);
      }
      const [swapped, invalid, wells] = ids as [string, string, string];
      const geometryOf = async (id: string) => (await lite.getSchema(id)).geometryColumn as string;
      // The checks against an area, and against an area that crosses the antimeridian.
      for (const bbox of [
        [114, -22, 117, -19],
        [170, -60, -170, 60],
        [0, 50, 10, 60],
      ] as [number, number, number, number][]) {
        await both(`area ${bbox.join(' ')}`, async (e) =>
          withoutTimes(await e.decide({ kind: 'set_project_area', bbox, reason: 'Licence area' })),
        );
        for (const id of ids) {
          await both(`checks of ${id} in ${bbox.join(' ')}`, async (e) => ({
            ...(await e.awaitJob<CheckSummary>(await e.runChecks(id))),
            durationMs: 0,
          }));
          await both(
            `issues of ${id} in ${bbox.join(' ')}`,
            async (e) => (await e.listIssues({ datasetId: id, limit: 1000 })).items,
          );
        }
      }
      // The area filter on geometries: valid or not, a geometry with a place that meets the box is
      // kept; one without a place is not.
      for (const [id, bbox] of [
        [invalid, [1.7, 57.4, 1.95, 57.65]],
        [invalid, [-180, -90, 180, 90]],
        [swapped, [115, -21, 116, -20]],
        [wells, [170, -60, -170, 60]],
      ] as [string, [number, number, number, number]][]) {
        const step: StepInput = { kind: 'filter', predicate: { bbox, geometry: await geometryOf(id) } };
        await both(`preview of the area filter ${bbox.join(' ')} on ${id}`, (e) => e.previewStep(id, step));
      }
      const kept: StepInput = {
        kind: 'filter',
        predicate: { bbox: [1.7, 57.4, 1.95, 57.65], geometry: await geometryOf(invalid) },
      };
      await both('apply the area filter', async (e) => {
        const r = await e.awaitJob<StepResult>(await e.applyStep(invalid, kept, 'Rows in the block'));
        return { ...r, audit: content(r.audit) };
      });
      await both('output rows after the filter', async (e) => {
        const rows: RowWindow['rows'] = [];
        const w = await e.getRows({ datasetId: invalid, stage: 'output', offset: 0, limit: 1000 });
        rows.push(...w.rows);
        return rows;
      });
      // A filter on a column that holds no geometries is refused alike (the native engine's
      // errors carry no detail).
      await both('area filter on a property', async (e) => {
        const p = await e.previewStep(wells, { kind: 'filter', predicate: { bbox: [0, 0, 1, 1], geometry: 'c0' } });
        return { ...p, error: { code: p.error?.code, message: p.error?.message, fix: p.error?.fix } };
      });
      // Edits of a geometry: a typed geometry, an emptied cell, and text, which no geometry is.
      const g = await geometryOf(wells);
      const point = { type: 'Point', coordinates: [1.5, 57.25] };
      for (const [what, value] of [
        ['a geometry', { value: { geometry: point } }],
        ['an unknown member order', { value: { geometry: { coordinates: [2, 58], type: 'Point' } } }],
        ['no value', { text: '' }],
        ['text', { text: 'POINT (1 2)' }],
        ['a number', { value: 5 }],
        ['an object without a type', { value: { geometry: { coordinates: [1, 2] } } }],
      ] as [
        string,
        Decision extends infer D ? (D extends { kind: 'edit_cell'; value: infer V } ? V : never) : never,
      ][]) {
        await both(`edit to ${what}`, async (e) =>
          withoutTimes(
            await e.decide({
              kind: 'edit_cell',
              datasetId: wells,
              rowId: 1,
              columnId: g,
              value,
              reason: `Set to ${what}`,
            }),
          ),
        );
        await both(`rows after the edit to ${what}`, (e) => allRows(e, wells));
        // The times in the history are each engine's clock.
        await both(`lineage after the edit to ${what}`, async (e) => {
          const l = await e.explainCell(wells, 1, g);
          return { ...l, history: l.history.map(({ at: _at, ...rest }) => rest) };
        });
        await both(`statistics after the edit to ${what}`, (e) => e.getColumnStats(wells, g));
      }
      await both('checks after the edits', async (e) => ({
        ...(await e.awaitJob<CheckSummary>(await e.runChecks(wells))),
        durationMs: 0,
      }));
      // The project opens again with the same geometries, decisions and issues.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      const { report, opened } = await openNatively(saved.bytes as Uint8Array);
      try {
        expect(report.checks.filter((c) => !c.ok)).toEqual([]);
        await sameState(opened.client, lite);
      } finally {
        stopNative(opened);
      }
      expect([...found].map(([path, order]) => `${path}: ${order}`)).toEqual([]);
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 90_000);

  it('re-checks only what a decision changes, with the issues a full check run gives', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    // The issues, every issue's rows and the health, which must be what a full run gives.
    const issuesOf = async (e: EngineClient, datasetId: string) => {
      const items = (await e.listIssues({ datasetId, limit: 1000 })).items;
      const rows = [];
      for (const i of items) rows.push((await e.listOccurrences(i.id, { offset: 0, limit: 1000 })).items);
      return { items, rows, health: await e.getHealth(datasetId) };
    };
    const both = async (what: string, d: Decision) => {
      const [a, b] = [await settled(() => nat.client.decide(d)), await settled(() => lite.decide(d))];
      const strip = (x: unknown) => (Array.isArray(x) ? (x as AuditEntry[]).map(content) : x);
      expect(strip(a), what).toEqual(strip(b));
      return a as AuditEntry[];
    };
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Rechecks', profile: { ...PROFILE } });
      const ids: string[] = [];
      for (const name of [
        'csv_timeseries_gaps_dups_flatline_spike.csv',
        'csv_latlon_swapped_out_of_range.csv',
        'csv_duplicates_rows_and_keys.csv',
        'csv_null_markers.csv',
        'csv_mixed_units_in_cells.csv',
        'geojson_invalid_geometries.geojson',
      ] as const) {
        const file = { kind: 'path' as const, path: fixturePath(name) };
        for (const e of [nat.client, lite]) {
          const d = await e.awaitJob<DatasetSummary>(await e.importFile(file));
          await e.awaitJob<CheckSummary>(await e.runChecks(d.id));
          if (e === lite) ids.push(d.id);
        }
      }
      // An edit changes only its own dataset; the project area changes them all.
      const same = async (what: string, only?: string) => {
        for (const id of only === undefined ? ids : [only]) {
          expect(await issuesOf(nat.client, id), `${what}: ${id}`).toEqual(await issuesOf(lite, id));
        }
      };
      await same('after the checks');
      let step = 0;
      for (const id of ids) {
        const { columns } = await lite.getSchema(id);
        const { rows } = await lite.getRows({ datasetId: id, stage: 'working', offset: 0, limit: 1000 });
        const r = Math.floor(rows.length / 2);
        // Each column of a row: another row's value (repeats, runs, duplicate keys and times), a
        // value far out (spikes, ranges), and no value; then the last edit is undone.
        for (const [j, c] of columns.entries()) {
          const other = rows[r + 1]?.cells[j] ?? null;
          const values: CellValue[] = [other, null];
          if (typeof other === 'number') values.push(other * 1000 + 7);
          let last: number | undefined;
          for (const v of values) {
            const what = `${id} ${c.name} row ${r} to ${JSON.stringify(v)}`;
            const [entry] = await both(what, {
              kind: 'edit_cell',
              datasetId: id,
              rowId: r,
              columnId: c.id,
              value: { value: v },
              reason: `Check ${step++}`,
            });
            last = entry?.seq ?? last;
            await same(what, id);
          }
          if (last !== undefined) {
            await both(`revert ${last}`, { kind: 'revert', seq: last, reason: `Undo ${step++}` });
            await same(`after reverting ${last}`, id);
          }
        }
        // A full run in between: the partial ones go on from its results.
        await both(`exclude a row of ${id}`, {
          kind: 'exclude_rows',
          datasetId: id,
          rows: [0],
          reason: 'Test row only',
        });
        await same(`after excluding a row of ${id}`, id);
      }
      for (const bbox of [[0, 50, 10, 60], [170, -60, -170, 60], null] as ([number, number, number, number] | null)[]) {
        const [entry] = await both(`area ${JSON.stringify(bbox)}`, {
          kind: 'set_project_area',
          bbox,
          reason: 'Licence area',
        });
        await same(`area ${JSON.stringify(bbox)}`);
        if (bbox !== null && entry !== undefined) {
          await both(`revert area ${entry.seq}`, { kind: 'revert', seq: entry.seq, reason: 'Back to before' });
          await same(`after reverting area ${entry.seq}`);
        }
      }
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 120_000);

  it('exports GeoJSON datasets, and points from latitude and longitude, as the TypeScript engine does', async () => {
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Export', profile: { ...PROFILE } });
      for (const name of [
        'geojson_wells_points_wgs84.geojson',
        'geojson_mixed_geometry_nested_props.geojson',
        'geojson_invalid_geometries.geojson',
        'geojson_legacy_crs_27700.geojson',
        'csv_latlon_swapped_out_of_range.csv',
        'csv_well_daily_golden.csv',
      ] as const) {
        const file = { kind: 'path' as const, path: fixturePath(name) };
        const [da, db] = [
          await nat.client.awaitJob<DatasetSummary>(await nat.client.importFile(file)),
          await lite.awaitJob<DatasetSummary>(await lite.importFile(file)),
        ];
        expect(await nat.client.listExportProfiles(da.id), `${name}: profiles`).toEqual(
          await lite.listExportProfiles(db.id),
        );
        for (const profile of [
          'geojson',
          'csv',
          'parquet',
          'excel',
          'shapefile',
          'kml',
          'flatgeobuf',
          'geopackage',
        ] as const) {
          const run = async (e: EngineClient, id: string) =>
            e.awaitJob<ExportResult>(await e.exportData({ datasetId: id, profile }));
          const [a, b] = [await settled(() => run(nat.client, da.id)), await settled(() => run(lite, db.id))];
          if ('code' in (b as object)) {
            expect(a, `${name} as ${profile}: refusal`).toEqual(b);
            continue;
          }
          const [x, y] = [a as ExportResult, b as ExportResult];
          expect(
            x.validation.checks.filter((c) => !c.ok),
            `${name} as ${profile}: native checks`,
          ).toEqual([]);
          expect([x.ok, y.ok]).toEqual([true, true]);
          expect(x.validation.checks.map((c) => [c.id, c.file ?? '', c.detail])).toEqual(
            y.validation.checks.map((c) => [c.id, c.file ?? '', c.detail]),
          );
          expect(x.manifest.dataset.columns, `${name} as ${profile}`).toEqual(y.manifest.dataset.columns);
          // The reference engine's readers verify the native package and its data file.
          const zip = x.bytes as Uint8Array;
          expect(readBack.package(zip, x.manifest).filter((c) => !c.ok)).toEqual([]);
          expect(x.manifest.substitutions, `${name} as ${profile}: substitutions`).toEqual(y.manifest.substitutions);
          if (profile === 'shapefile') {
            sameShapefile(zip, y.bytes as Uint8Array, `${name} as ${profile}`);
            continue;
          }
          const dataFile =
            profile === 'excel'
              ? 'data.xlsx'
              : profile === 'flatgeobuf'
                ? 'data.fgb'
                : profile === 'geopackage'
                  ? 'data.gpkg'
                  : `data.${profile}`;
          const [fx, fy] = [readZip(zip).read(dataFile), readZip(y.bytes as Uint8Array).read(dataFile)];
          if (profile === 'geopackage') {
            sameGeoPackage(fx, fy, `${name} as ${profile}`);
          } else if (profile === 'flatgeobuf') {
            sameBytes(fx, fy, `${name} as ${profile}`);
          } else if (profile === 'geojson' || profile === 'csv' || profile === 'kml') {
            // Both engines write the same file, byte for byte.
            expect(new TextDecoder().decode(fx), `${name} as ${profile}`).toBe(new TextDecoder().decode(fy));
          } else if (profile === 'parquet') {
            const shape = { rowCount: x.manifest.dataset.rowCount, columns: x.manifest.dataset.columns };
            expect((await readBack.parquet(fx, shape, dataFile)).filter((c) => !c.ok)).toEqual([]);
          } else {
            expect(workbookSheet(fx, 'Data'), `${name}: Data sheet`).toEqual(workbookSheet(fy, 'Data'));
          }
        }
      }
    } finally {
      stopNative(nat);
      lite.close();
    }
  }, 90_000);
  it('transforms coordinates as the TypeScript engine does: previews, entries, views, checks, edits, exports and refusals', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tw-crs-'));
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const found = new Map<string, string>();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      const strip = (v: unknown) =>
        Array.isArray(v) && v.every((x) => typeof x === 'object' && x !== null && 'hash' in x)
          ? (v as AuditEntry[]).map(content)
          : v;
      expect(strip(x), what).toEqual(strip(y));
      orderDifferences(strip(x), strip(y), what, found);
      return [x as T, y as T];
    };
    const step = async (what: string, id: string, s: StepInput) => {
      await both(`${what}: preview`, (e) => e.previewStep(id, s));
      const [a, b] = await both(`${what}: apply`, async (e) => {
        const r = await e.awaitJob<StepResult>(await e.applyStep(id, s, `Step: ${what}`));
        return { ...r, audit: content(r.audit) };
      });
      expect(a.audit, what).toEqual(b.audit);
      for (const stage of ['working', 'output'] as const) {
        await both(`${what}: ${stage} schema`, (e) => e.getSchema(id, stage));
      }
      await sameDataset(nat.client, lite, id, what, found);
      return a.step.id;
    };
    const exported = async (what: string, id: string) => {
      for (const profile of ['geojson', 'csv', 'shapefile', 'kml', 'flatgeobuf', 'geopackage'] as const) {
        const run = async (e: EngineClient) => e.awaitJob<ExportResult>(await e.exportData({ datasetId: id, profile }));
        const [a, b] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
        if ('code' in (b as object)) {
          expect(a, `${what} as ${profile}: refusal`).toEqual(b);
          continue;
        }
        const [x, y] = [a as ExportResult, b as ExportResult];
        expect([x.ok, y.ok], `${what} as ${profile}`).toEqual([true, true]);
        expect(x.manifest.dataset, `${what} as ${profile}`).toEqual(y.manifest.dataset);
        expect(x.validation.checks.map((c) => [c.id, c.file ?? '', c.detail])).toEqual(
          y.validation.checks.map((c) => [c.id, c.file ?? '', c.detail]),
        );
        if (profile === 'shapefile') {
          sameShapefile(x.bytes as Uint8Array, y.bytes as Uint8Array, `${what} as ${profile}`);
          continue;
        }
        if (profile === 'flatgeobuf') {
          const fgb = (r: ExportResult) => readZip(r.bytes as Uint8Array).read('data.fgb');
          sameBytes(fgb(x), fgb(y), `${what} as ${profile}`);
          continue;
        }
        if (profile === 'geopackage') {
          const gpkg = (r: ExportResult) => readZip(r.bytes as Uint8Array).read('data.gpkg');
          sameGeoPackage(gpkg(x), gpkg(y), `${what} as ${profile}`);
          continue;
        }
        const file = (r: ExportResult) =>
          new TextDecoder().decode(readZip(r.bytes as Uint8Array).read(`data.${profile}`));
        expect(file(x), `${what} as ${profile}`).toBe(file(y));
      }
    };
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Coordinates', profile: { ...PROFILE } });
      // Wells on British National Grid: one without an easting, one far off any grid.
      const bng = join(folder, 'wells_bng.csv');
      writeFileSync(
        bng,
        'well,Easting,Northing,depth\nW1,651409.903,313177.270,1200\nW2,577274.99,69740.50,980\nW3,400000,500000,1500\nW4,,250000,800\nW5,9e9,1e12,10\n',
      );
      const imported = async (path: string) => {
        const file = { kind: 'path' as const, path };
        const [d] = await both(`import ${path}`, async (e) => {
          const ds = await e.awaitJob<DatasetSummary>(await e.importFile(file));
          await e.awaitJob<CheckSummary>(await e.runChecks(ds.id));
          return ds;
        });
        return d.id;
      };
      const wells = await imported(bng);
      const plainPath = join(folder, 'plain.csv');
      writeFileSync(plainPath, 'a,b\n1,2\n');
      const plain = await imported(plainPath);
      const golden = await imported(fixturePath('csv_well_daily_golden.csv'));
      // Refused alike: a dataset whose CRS is not known, and one already in the CRS asked for.
      await both('no CRS', (e) => e.previewStep(plain, { kind: 'transform_crs', toCrs: 'EPSG:4326' }));
      await both('already there', (e) => e.previewStep(golden, { kind: 'transform_crs', toCrs: 'EPSG:4326' }));
      await both('no CRS, applied', async (e) =>
        e.awaitJob<StepResult>(await e.applyStep(plain, { kind: 'transform_crs', toCrs: 'EPSG:4326' }, 'x')),
      );
      await both('grid stated', (e) =>
        e.decide({
          kind: 'override_detection',
          datasetId: wells,
          property: 'crs',
          value: { code: 'EPSG:27700', source: 'user' },
          reason: 'Grid stated by the survey contractor',
        }),
      );
      const sourceEasting = (await lite.getSchema(wells)).columns.find((c) => c.role.value === 'easting')?.id as string;
      for (const toCrs of ['EPSG:27700', 'EPSG:9999', 'EPSG:3857', 'OGC:CRS83', '']) {
        await both(`to ${toCrs}`, (e) => e.previewStep(wells, { kind: 'transform_crs', toCrs }));
      }
      await step('wells to WGS 84', wells, { kind: 'transform_crs', toCrs: 'EPSG:4326' });
      await step('wells to UTM 30N', wells, { kind: 'transform_crs', toCrs: 'EPSG:32630' });
      await exported('wells in UTM', wells);
      // An edit of either coordinate moves both transformed ones; the checks see it.
      const base = (await lite.getSchema(wells)).columns;
      const easting = base.find((c) => c.derivedFrom !== undefined && c.role.value === 'easting')?.id as string;
      await both('edit a transformed cell', (e) =>
        e.decide({
          kind: 'edit_cell',
          datasetId: wells,
          rowId: 0,
          columnId: easting,
          value: { value: 1 },
          reason: 'x',
        }),
      );
      await both('edit the source easting', (e) =>
        e.decide({
          kind: 'edit_cell',
          datasetId: wells,
          rowId: 1,
          columnId: sourceEasting,
          value: { value: 590000 },
          reason: 'Corrected easting',
        }),
      );
      await sameDataset(nat.client, lite, wells, 'easting edited', found);
      await both('remove the first transformation', async (e) =>
        content(await e.removeStep(wells, 's1', 'Straight to UTM')),
      );
      await sameDataset(nat.client, lite, wells, 'first transformation removed', found);
      await exported('wells straight to UTM', wells);

      // A recipe carries the transformation to next month's wells on the same grid, and does not
      // fit data whose CRS is not known.
      const noTimes = <T>(x: T): T =>
        JSON.parse(JSON.stringify(x).replace(/"(savedAt|createdAt)":"[^"]*"/g, '"$1":""')) as T;
      const nextPath = join(folder, 'wells_bng_next.csv');
      writeFileSync(nextPath, 'well,Easting,Northing,depth\nW6,612000,288000,1300\nW7,455000,1205000,700\n');
      const nextWells = await imported(nextPath);
      await both('next grid stated', (e) =>
        e.decide({
          kind: 'override_detection',
          datasetId: nextWells,
          property: 'crs',
          value: { code: 'EPSG:27700', source: 'user' },
          reason: 'Same survey contractor',
        }),
      );
      const recipes = new Map<EngineClient, Uint8Array>();
      await both('save the recipe', async (e) => {
        const r = await e.saveRecipe({ datasetId: wells, name: 'Wells to UTM', export: null });
        recipes.set(e, r.bytes);
        return noTimes(r.recipe);
      });
      const recipeFile = (e: EngineClient) => ({
        kind: 'bytes' as const,
        bytes: recipes.get(e) as Uint8Array,
        name: 'wells.twr',
      });
      const fits: boolean[] = [];
      for (const id of [nextWells, plain]) {
        const [plan] = await both(`plan the recipe on ${id}`, async (e) =>
          noTimes(await e.planRecipe(id, recipeFile(e))),
        );
        fits.push(plan.fits);
      }
      expect(fits).toEqual([true, false]);
      await both('run the recipe', async (e) =>
        noTimes(await e.awaitJob<RecipeRun>(await e.applyRecipe(nextWells, recipeFile(e), 'Next month'))),
      );
      expect((await lite.getSchema(nextWells)).crs?.value.code).toBe('EPSG:32630');
      await sameDataset(nat.client, lite, nextWells, 'recipe run', found);

      // Geometries: a legacy CRS member, points, every geometry type, and broken geometries.
      for (const [name, chain] of [
        ['geojson_legacy_crs_27700.geojson', ['EPSG:4326']],
        ['geojson_wells_points_wgs84.geojson', ['EPSG:32631', 'EPSG:23031']],
        ['geojson_mixed_geometry_nested_props.geojson', ['EPSG:2154']],
        ['geojson_invalid_geometries.geojson', ['EPSG:25831']],
        ['csv_latlon_swapped_out_of_range.csv', ['EPSG:27700', 'EPSG:4258']],
      ] as const) {
        const id = await imported(fixturePath(name));
        for (const toCrs of chain) {
          const [p] = await both(`${name} to ${toCrs}: preview`, (e) =>
            e.previewStep(id, { kind: 'transform_crs', toCrs }),
          );
          if (!p.ok) continue;
          await step(`${name} to ${toCrs}`, id, { kind: 'transform_crs', toCrs });
        }
        await exported(name, id);
      }
      // An export's record names when the package was made, and the package holds that time.
      const log = async (e: EngineClient) =>
        (await e.listAudit({ offset: 0, limit: 500 })).items.map(({ at: _a, prev: _p, hash: _h, ...rest }) =>
          JSON.parse(
            JSON.stringify(rest)
              .replace(/"(createdAt|savedAt)":"[^"]*"/g, '"$1":""')
              .replace(/"packageSha256":"[0-9a-f]*"/g, '"packageSha256":""'),
          ),
        );
      expect(await log(nat.client)).toEqual(await log(lite));
      expect([...found].map(([path, order]) => `${path}: ${order}`)).toEqual([]);

      // The steps come back with the project: the TypeScript engine and a fresh native engine open
      // the native file with every check passing and every view as it was.
      const saved = await nat.client.awaitJob<SaveResult>(await nat.client.saveProject());
      const bytes = saved.bytes as Uint8Array;
      const opener = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
      const { report, opened } = await openNatively(bytes);
      try {
        const byReference = await opener.awaitJob<ProjectOpenReport>(
          await opener.openProject({ kind: 'bytes', bytes, name: saved.fileName }),
        );
        expect(byReference.checks.filter((c) => !c.ok)).toEqual([]);
        expect(report.checks.filter((c) => !c.ok)).toEqual([]);
        await sameState(opener, nat.client);
        await sameState(opened.client, nat.client);
      } finally {
        opener.close();
        stopNative(opened);
      }
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(folder, { recursive: true, force: true });
    }
  }, 180_000);
  it('places rows on the map as the TypeScript engine does: every source, CRS, stage, limit and refusal', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tw-places-'));
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const found = new Map<string, string>();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      const strip = (v: unknown) =>
        Array.isArray(v) && v.every((i) => typeof i === 'object' && i !== null && 'hash' in i)
          ? (v as AuditEntry[]).map(content)
          : v;
      expect(strip(x), what).toEqual(strip(y));
      orderDifferences(strip(x), strip(y), what, found);
      return [x as T, y as T];
    };
    const places = async (
      what: string,
      datasetId: string,
      extra: { stage?: 'working' | 'output'; limit?: number } = {},
    ) => {
      const [p] = await both(`${what}: places`, (e) =>
        e.getPlaces({
          datasetId,
          stage: extra.stage ?? 'working',
          ...(extra.limit === undefined ? {} : { limit: extra.limit }),
        }),
      );
      // The density view and the places of a box, over the whole world and around the data.
      const stage = extra.stage ?? 'working';
      for (const level of [0, 5, 12, 22]) {
        const [d] = await both(`${what}: density at ${level}`, (e) => e.getDensity({ datasetId, stage, level }));
        if (d.bounds !== null) {
          const [w, s, e2, n] = d.bounds;
          const box: [number, number, number, number] = [w, s, (w + e2) / 2, (s + n) / 2];
          await both(`${what}: density at ${level} in ${box.join(' ')}`, (e) =>
            e.getDensity({ datasetId, stage, level, bbox: box }),
          );
          await both(`${what}: places in ${box.join(' ')}`, (e) =>
            e.getPlaces({ datasetId, stage, bbox: box, limit: 3 }),
          );
        }
      }
      return p;
    };
    const applied = async (e: EngineClient, job: Awaited<ReturnType<EngineClient['applyStep']>>) => {
      const r = await e.awaitJob<StepResult>(job);
      return { ...r, audit: content(r.audit) };
    };
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Places', profile: { ...PROFILE } });
      const imported = async (path: string) => {
        const file = { kind: 'path' as const, path };
        const [d] = await both(`import ${path}`, async (e) => e.awaitJob<DatasetSummary>(await e.importFile(file)));
        return d.id;
      };
      // Every GeoJSON fixture, and coordinates in columns, as the import finds them.
      const seen: Record<string, PlacesWindow> = {};
      for (const name of [
        ...GEOJSON_FIXTURES,
        'csv_latlon_swapped_out_of_range.csv' as const,
        'csv_well_daily_golden.csv' as const,
      ]) {
        const id = await imported(fixturePath(name));
        seen[name] = await places(name, id);
      }
      expect(seen['geojson_wells_points_wgs84.geojson']?.placed).toBeGreaterThan(0);
      expect(seen['geojson_legacy_crs_27700.geojson']?.transformed).toBe(true);

      // British National Grid in columns: transformed for the map, and refused without a CRS.
      const bng = join(folder, 'wells_bng.csv');
      writeFileSync(
        bng,
        'well,Easting,Northing,depth\nW1,651409.903,313177.270,1200\nW2,577274.99,69740.50,980\nW3,400000,500000,1500\nW4,,250000,800\nW5,9e9,1e12,10\n',
      );
      const wells = await imported(bng);
      expect((await places('no CRS', wells)).unplaced).not.toBeNull();
      await both('grid stated', (e) =>
        e.decide({
          kind: 'override_detection',
          datasetId: wells,
          property: 'crs',
          value: { code: 'EPSG:27700', source: 'user' },
          reason: 'Grid stated by the survey contractor',
        }),
      );
      const grid = await places('British National Grid', wells);
      expect([grid.transformed, grid.placed, grid.rows]).toEqual([true, 3, 5]);
      for (const code of ['EPSG:3857', 'EPSG:4258', 'EPSG:2154']) {
        await both(`CRS ${code}`, (e) =>
          e.decide({
            kind: 'override_detection',
            datasetId: wells,
            property: 'crs',
            value: { code, source: 'user' },
            reason: `Try ${code}`,
          }),
        );
        await places(code, wells);
      }

      // Stages, limits, filters and selections on the wells of the WGS 84 fixture.
      const points = await imported(fixturePath('geojson_wells_points_wgs84.geojson'));
      for (const limit of [0, 1, 2, 100_000]) await places(`limit ${limit}`, points, { limit });
      for (const limit of [-1, 1.5, 100_001]) await places(`bad limit ${limit}`, points, { limit });
      await both('bad stage', (e) => e.getPlaces({ datasetId: points, stage: 'final' as 'working' }));
      await both('no dataset', (e) => e.getPlaces({ datasetId: 'd999', stage: 'working' }));
      for (const bbox of [[1, 2, 0, 3], [0, 0, 1], [0, 0, 1, null], 'world'] as unknown as [
        number,
        number,
        number,
        number,
      ][]) {
        await both(`bad box ${JSON.stringify(bbox)}`, (e) =>
          e.getPlaces({ datasetId: points, stage: 'working', bbox }),
        );
      }
      for (const level of [-1, 1.5, 23, undefined, null]) {
        await both(`bad level ${String(level)}`, (e) =>
          e.getDensity({ datasetId: points, stage: 'working', level: level as number }),
        );
      }
      const schema = await lite.getSchema(points);
      const geometry = schema.geometryColumn as string;
      await both('filter', async (e) =>
        applied(
          e,
          await e.applyStep(
            points,
            { kind: 'filter', predicate: { bbox: [0, 50, 3, 62], geometry } },
            'Southern block',
          ),
        ),
      );
      await places('filtered output', points, { stage: 'output' });
      await places('filtered working', points);
      const other = schema.columns.find((c) => c.id !== geometry)?.id as string;
      await both('select', async (e) =>
        applied(e, await e.applyStep(points, { kind: 'select_columns', columnIds: [other] }, 'Names only')),
      );
      expect((await places('no geometry in the output', points, { stage: 'output' })).unplaced).not.toBeNull();
      // A transformation would hide the geometry the filter reads, so it is refused while the
      // filter is there; on a dataset without one, the transformed geometry is placed back in WGS 84.
      for (const toCrs of ['EPSG:32631']) {
        await both(`${toCrs} after the filter: preview`, (e) =>
          e.previewStep(points, { kind: 'transform_crs', toCrs }),
        );
        await both(`${toCrs} after the filter`, async (e) =>
          applied(e, await e.applyStep(points, { kind: 'transform_crs', toCrs }, 'UTM')),
        );
      }
      const again = await imported(fixturePath('geojson_wells_points_wgs84.geojson'));
      await both('to UTM', async (e) =>
        applied(e, await e.applyStep(again, { kind: 'transform_crs', toCrs: 'EPSG:32631' }, 'UTM')),
      );
      expect((await places('UTM', again)).transformed).toBe(true);
      expect([...found].map(([path, order]) => `${path}: ${order}`)).toEqual([]);
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(folder, { recursive: true, force: true });
    }
  }, 120_000);
  it('draws charts as the TypeScript engine does: every x type, stage, span count, range, edit and refusal', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tw-series-'));
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const found = new Map<string, string>();
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      const strip = (v: unknown) =>
        Array.isArray(v) && v.every((i) => typeof i === 'object' && i !== null && 'hash' in i)
          ? (v as AuditEntry[]).map(content)
          : v;
      expect(strip(x), what).toEqual(strip(y));
      orderDifferences(strip(x), strip(y), what, found);
      return [x as T, y as T];
    };
    const apply = (datasetId: string, s: unknown, reason: string) => async (e: EngineClient) => {
      const r = await e.awaitJob<StepResult>(await e.applyStep(datasetId, s as StepInput, reason));
      return { step: r.step, description: r.description, descriptionText: r.descriptionText, outputRows: r.outputRows };
    };
    const imported = async (path: string) => {
      const file = { kind: 'path' as const, path };
      const [d] = await both(`import ${path}`, async (e) => e.awaitJob<DatasetSummary>(await e.importFile(file)));
      return d.id;
    };
    const seen = new Set<string>();
    /** Each x column of a stage against its first six number columns, at several span counts and ranges. */
    const charts = async (
      what: string,
      datasetId: string,
      stage: 'working' | 'output' = 'working',
      spans: (number | undefined)[] = [1, 7, undefined],
    ) => {
      const schema = await lite.getSchema(datasetId, stage);
      const y = schema.columns
        .filter((c) => c.type.value === 'integer' || c.type.value === 'number')
        .map((c) => c.id)
        .slice(0, 6);
      if (y.length === 0) return 0;
      let drawn = 0;
      for (const x of schema.columns) {
        if (!['date', 'datetime', 'integer', 'number'].includes(x.type.value)) continue;
        for (const buckets of spans) {
          const q = { datasetId, stage, x: x.id, y, ...(buckets === undefined ? {} : { buckets }) };
          const [w] = await both(`${what}: ${x.name} in ${String(buckets)} spans`, (e) => e.getSeries(q));
          if (!Array.isArray(w.extent)) continue;
          drawn += w.series.reduce((n, s) => n + s.x.length, 0);
          if (w.decimated) seen.add('decimated');
          if (w.repeats) seen.add('repeats');
          if (w.series.some((s) => s.breaks.length > 0)) seen.add('breaks');
          if (w.x.type === 'date' || w.x.type === 'datetime') seen.add(w.x.type);
          const [lo, hi] = w.extent;
          for (const range of [
            [lo, (lo + hi) / 2],
            [(lo * 3 + hi) / 4, hi],
          ] as [number, number][]) {
            await both(`${what}: ${x.name} in ${String(buckets)} spans, ${range.join(' to ')}`, (e) =>
              e.getSeries({ ...q, range }),
            );
          }
        }
      }
      return drawn;
    };
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Charts', profile: { ...PROFILE } });
      // Every CSV fixture and the spreadsheets with dates, as the import reads them.
      for (const name of [...CSV_FIXTURES, 'xlsx_text_and_serial_dates.xlsx' as const, 'xlsx_date1904.xlsx' as const]) {
        await charts(name, await imported(fixturePath(name)));
      }

      // Shuffled x with repeats, missing x and missing numbers, over many span counts.
      const long = join(folder, 'long.csv');
      const lines = ['k,when,x,y,z'];
      for (let i = 0; i < 5000; i++) {
        const x = (i * 7919) % 97 === 3 ? '' : String(((i * 37) % 2111) + (i % 5 === 0 ? 0.25 : 0));
        const when = i % 11 === 0 ? '' : new Date(Date.UTC(2026, 0, 1) + ((i * 7) % 4999) * 600_000).toISOString();
        const y = i % 13 === 0 ? '' : i % 17 === 0 ? '<0.5' : String(Math.round(Math.sin(i / 7) * 1000) / 10);
        const z = i % 29 === 0 ? '' : String((i * 101) % 17);
        lines.push(`${i},${when},${x},${y},${z}`);
      }
      writeFileSync(long, `${lines.join('\n')}\n`);
      const longId = await imported(long);
      expect(await charts('long', longId, 'working', [1, 2, 3, 7, 50, 1000, 4096, undefined])).toBeGreaterThan(0);

      // Edits, exclusions, conversions and calculations in the working stage; filters and a resample in the output.
      const golden = await imported(fixturePath('csv_well_daily_golden.csv'));
      const schema = await lite.getSchema(golden);
      const col = (name: string) => schema.columns.find((c) => c.name === name)?.id ?? '';
      for (const d of [
        {
          kind: 'edit_cell',
          datasetId: golden,
          rowId: 4,
          columnId: col('Pressure'),
          value: { text: '1999.5' },
          reason: 'Gauge re-read',
        },
        {
          kind: 'edit_cell',
          datasetId: golden,
          rowId: 7,
          columnId: col('date'),
          value: { text: '2025-11-30T06:00:00' },
          reason: 'Logged a day late',
        },
        { kind: 'edit_cell', datasetId: golden, rowId: 9, columnId: col('Oil'), value: null, reason: 'Meter fault' },
        { kind: 'exclude_rows', datasetId: golden, rows: [2, 3, 10], reason: 'Test separator' },
      ] as Decision[]) {
        await both(`${d.kind} ${'rowId' in d ? d.rowId : ''}`, async (e) => (await e.decide(d)).map(content));
      }
      await both(
        'a conversion',
        apply(golden, { kind: 'convert_unit', columnId: col('Oil'), toUnit: 'm3/d', mode: 'add_column' }, 'Metric'),
      );
      await both(
        'a calculation',
        apply(
          golden,
          {
            kind: 'calculate',
            name: 'GOR',
            expression: { op: 'divide', left: { column: col('Gas') }, right: { column: col('Oil') } },
          },
          'Gas-oil ratio',
        ),
      );
      await charts('edited', golden);
      await both(
        'a filter',
        apply(golden, { kind: 'filter', predicate: { column: col('Water cut'), op: 'lt', value: 12 } }, 'Low cut'),
      );
      await charts('filtered output', golden, 'output');
      await both(
        'a resample',
        apply(
          golden,
          {
            kind: 'resample',
            time: col('date'),
            interval: 'week',
            by: [col('well_id')],
            aggregations: [
              { column: col('Oil'), method: 'mean' },
              { column: col('Pressure'), method: 'max' },
              { column: col('date'), method: 'min' },
            ],
            gaps: 'mark',
          },
          'Weekly',
        ),
      );
      await charts('resampled output', golden, 'output');

      expect([...seen].sort()).toEqual(['breaks', 'date', 'datetime', 'decimated', 'repeats']);

      // Every refusal.
      const ask = (q: Record<string, unknown>) =>
        both(`refusal ${JSON.stringify(q)}`, (e) =>
          e.getSeries({ datasetId: golden, stage: 'working', x: col('date'), y: [col('Oil')], ...q } as never),
        );
      for (const q of [
        { datasetId: 'd999' },
        { stage: 'final' },
        { x: 'c99' },
        { x: undefined },
        { x: 7 },
        { x: col('well_id') },
        { y: [] },
        { y: Array(7).fill(col('Oil')) },
        { y: undefined },
        { y: [col('Oil'), 3] },
        { y: [col('Oil'), 'c99'] },
        { y: [col('date')] },
        { y: [col('well_id')] },
        { y: [col('Oil'), col('Gas'), col('Oil')] },
        { buckets: 0 },
        { buckets: 4097 },
        { buckets: 1.5 },
        { buckets: -3 },
        { buckets: null },
        { buckets: '9' },
        { buckets: true },
        { range: [2, 1] },
        { range: [0] },
        { range: null },
        { range: [0, '9'] },
        { range: 'all' },
      ]) {
        const [r] = await ask(q);
        expect(r, JSON.stringify(q)).toHaveProperty('code');
      }
      expect([...found].map(([path, order]) => `${path}: ${order}`)).toEqual([]);
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(folder, { recursive: true, force: true });
    }
  }, 180_000);
  it('writes Shapefiles as the TypeScript engine does: polygons, holes, heights, text that does not fit and refusals', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tw-shapefile-'));
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const square = (x: number, y: number, size: number, clockwise: boolean) => {
      const ring = [
        [x, y],
        [x + size, y],
        [x + size, y + size],
        [x, y + size],
        [x, y],
      ];
      return clockwise ? ring.reverse() : ring;
    };
    const feature = (geometry: unknown, properties: Record<string, unknown>) => ({
      type: 'Feature',
      geometry,
      properties,
    });
    const files: Record<string, unknown[]> = {
      polygons: [
        feature(
          { type: 'Polygon', coordinates: [square(1, 50, 2, false), square(1.5, 50.5, 0.5, true)] },
          { name: 'Block A', depth: 1200.5, wells: 3, active: true, note: 'x'.repeat(300) },
        ),
        feature(
          { type: 'MultiPolygon', coordinates: [[square(4, 52, 1, true)], [square(6, 52, 1, false)]] },
          { name: ' Block B', depth: -0.25, wells: 0, active: false, note: 'short' },
        ),
        feature(null, { name: 'Unsurveyed', depth: null, wells: null, active: null, note: null }),
      ],
      lines: [
        feature(
          {
            type: 'LineString',
            coordinates: [
              [1, 50, -10],
              [2, 51, -12.5],
            ],
          },
          { name: 'Pipeline 1', km: 12.75 },
        ),
        feature(
          {
            type: 'MultiLineString',
            coordinates: [
              [
                [3, 50, 0],
                [4, 50, 1],
              ],
              [
                [5, 51, 2],
                [6, 52, 3],
              ],
            ],
          },
          { name: 'Pipeline 2', km: 8 },
        ),
      ],
      points: [
        feature({ type: 'Point', coordinates: [2.5, 56] }, { name: 'W1' }),
        feature(
          {
            type: 'MultiPoint',
            coordinates: [
              [3, 57],
              [3.5, 57.5],
            ],
          },
          { name: 'Cluster' },
        ),
      ],
      dimensions: [
        feature({ type: 'Point', coordinates: [2.5, 56] }, { name: 'W1' }),
        feature({ type: 'Point', coordinates: [3, 57, 120] }, { name: 'W2' }),
      ],
      collections: [
        feature(
          {
            type: 'GeometryCollection',
            geometries: [
              { type: 'Point', coordinates: [1, 50] },
              {
                type: 'LineString',
                coordinates: [
                  [1, 50],
                  [2, 51],
                ],
              },
            ],
          },
          { name: 'Pad & <site>', note: 'tab\there, bell \u0007' },
        ),
        feature(
          { type: 'GeometryCollection', geometries: [{ type: 'Point', coordinates: [3, 52, 7] }] },
          {
            name: 'Single',
            note: 'line one\r\nline two',
          },
        ),
        feature({ type: 'Point', coordinates: 'nowhere' }, { name: 'Broken', note: null }),
      ],
    };
    const seen: Record<string, { shapeType: number; substitutions: string[] }> = {};
    const kmlSeen: Record<string, string[]> = {};
    const fgbSeen: Record<string, string[]> = {};
    try {
      for (const e of [nat.client, lite]) await e.newProject({ name: 'Shapefiles', profile: { ...PROFILE } });
      for (const [name, features] of Object.entries(files)) {
        const path = join(folder, `${name}.geojson`);
        writeFileSync(path, JSON.stringify({ type: 'FeatureCollection', features }));
        const file = { kind: 'path' as const, path };
        const [da, db] = [
          await nat.client.awaitJob<DatasetSummary>(await nat.client.importFile(file)),
          await lite.awaitJob<DatasetSummary>(await lite.importFile(file)),
        ];
        expect(await nat.client.listExportProfiles(da.id), `${name}: profiles`).toEqual(
          await lite.listExportProfiles(db.id),
        );
        for (const profile of ['shapefile', 'kml', 'flatgeobuf', 'geopackage'] as const) {
          const run = async (e: EngineClient, id: string) =>
            e.awaitJob<ExportResult>(await e.exportData({ datasetId: id, profile }));
          const [a, b] = [await settled(() => run(nat.client, da.id)), await settled(() => run(lite, db.id))];
          const what = `${name} as ${profile}`;
          if ('code' in (b as object)) {
            expect(a, `${what}: refusal`).toEqual(b);
            continue;
          }
          const [x, y] = [a as ExportResult, b as ExportResult];
          expect([x.ok, y.ok], what).toEqual([true, true]);
          expect(x.validation.checks.map((c) => [c.id, c.file ?? '', c.detail])).toEqual(
            y.validation.checks.map((c) => [c.id, c.file ?? '', c.detail]),
          );
          expect(x.manifest.substitutions, `${what}: substitutions`).toEqual(y.manifest.substitutions);
          expect(
            x.manifest.files.map((f) => [f.path, f.role]),
            what,
          ).toEqual(y.manifest.files.map((f) => [f.path, f.role]));
          if (profile === 'kml') {
            const kml = (r: ExportResult) => new TextDecoder().decode(readZip(r.bytes as Uint8Array).read('data.kml'));
            expect(kml(x), what).toBe(kml(y));
            kmlSeen[name] = x.manifest.substitutions.map((t) => t.what);
            continue;
          }
          if (profile === 'flatgeobuf') {
            const fgb = (r: ExportResult) => readZip(r.bytes as Uint8Array).read('data.fgb');
            sameBytes(fgb(x), fgb(y), what);
            fgbSeen[name] = x.manifest.substitutions.map((t) => t.what);
            continue;
          }
          if (profile === 'geopackage') {
            const gpkg = (r: ExportResult) => readZip(r.bytes as Uint8Array).read('data.gpkg');
            sameGeoPackage(gpkg(x), gpkg(y), what);
            continue;
          }
          sameShapefile(x.bytes as Uint8Array, y.bytes as Uint8Array, what);
          const shp = readZip(x.bytes as Uint8Array).read('data.shp');
          seen[name] = {
            shapeType: new DataView(shp.buffer, shp.byteOffset).getInt32(32, true),
            substitutions: x.manifest.substitutions.map((t) => t.what),
          };
        }
      }
      // Polygons with long and padded text, lines with heights, points written as multipoints;
      // geometries with and without heights refused.
      expect(seen).toEqual({
        polygons: { shapeType: 5, substitutions: ['the columns name, note'] },
        lines: { shapeType: 13, substitutions: [] },
        points: { shapeType: 8, substitutions: [] },
      });
      // KML holds them all, mixed heights included; text XML cannot carry goes beside it.
      expect(kmlSeen).toEqual({
        polygons: [],
        lines: [],
        points: [],
        dimensions: [],
        collections: ['the column note', '1 geometry'],
      });
      // FlatGeobuf holds any mix of kinds and long text, but not heights on only some geometries.
      expect(fgbSeen).toEqual({ polygons: [], lines: [], points: [] });
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(folder, { recursive: true, force: true });
    }
  }, 120_000);
  it('pauses long jobs as the TypeScript engine does: the hold on the project, refusals, resume and cancel (NFR-05)', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tw-pause-'));
    const nat = startNative(['--fixed-clock', START, '--seed', '1', '--owner', 'Prasad']);
    const lite = await (ENGINE_FACTORIES['tracewell-ts'] as () => Promise<EngineClient>)();
    const engines = [nat.client, lite];
    const both = async <T>(what: string, run: (e: EngineClient) => Promise<T>): Promise<[T, T]> => {
      const [x, y] = [await settled(() => run(nat.client)), await settled(() => run(lite))];
      expect(x, what).toEqual(y);
      return [x as T, y as T];
    };
    // Each engine's job events but progress, in the order it sent them.
    const events = new Map<EngineClient, { type: string; jobId: string }[]>();
    for (const e of engines) {
      const seen: { type: string; jobId: string }[] = [];
      events.set(e, seen);
      e.onEvent((ev) => {
        if (ev.type.startsWith('job.') && ev.type !== 'job.progress' && 'jobId' in ev) {
          seen.push({ type: ev.type, jobId: ev.jobId });
        }
      });
    }
    const eventsOf = (e: EngineClient, jobId: string) =>
      (events.get(e) ?? []).filter((x) => x.jobId === jobId).map((x) => x.type);
    const reached = async (e: EngineClient, jobId: string, type: string) => {
      for (let waited = 0; !eventsOf(e, jobId).includes(type); waited += 5) {
        if (waited > 60_000) throw new Error(`job ${jobId} sent no ${type}, only ${eventsOf(e, jobId).join(', ')}`);
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    /** Starts a job in both engines and pauses it at once, as someone pressing Pause straight away. */
    const paused = async (start: (e: EngineClient) => Promise<JobHandle>): Promise<Map<EngineClient, string>> => {
      const jobs = new Map<EngineClient, string>();
      for (const e of engines) {
        const h = await start(e);
        await e.pauseJob(h.jobId);
        await reached(e, h.jobId, 'job.paused');
        jobs.set(e, h.jobId);
      }
      return jobs;
    };
    const id = (jobs: Map<EngineClient, string>, e: EngineClient) => jobs.get(e) ?? 'none';
    // A call that answers nothing: the native engine sends null where the TypeScript engine sends
    // undefined, so only whether it was taken or refused is compared.
    const taken = (call: Promise<void>) => call.then(() => 'taken');
    try {
      for (const e of engines) await e.newProject({ name: 'Pauses', profile: { ...PROFILE } });
      // Long enough that both engines reach a pause point well before they finish.
      const path = join(folder, 'long_rates.csv');
      const lines = ['well,date,oil_rate,gas_rate'];
      for (let i = 0; i < 200_000; i++) {
        const day = new Date(Date.UTC(2020, 0, 1) + (i % 2000) * 86_400_000).toISOString().slice(0, 10);
        lines.push(`W-${(i % 40) + 1},${day},${((i * 37) % 9973) / 10},${((i * 53) % 7919) / 4}`);
      }
      writeFileSync(path, `${lines.join('\n')}\n`);
      const file = { kind: 'path' as const, path };
      // Every call that would change the project or start a job; a paused job refuses them all
      // before it looks at what they ask.
      const held: Record<(typeof HELD_WHILE_PAUSED)[number], (e: EngineClient) => Promise<unknown>> = {
        newProject: (e) => e.newProject({ name: 'Other', profile: { ...PROFILE } }),
        setProfile: (e) => taken(e.setProfile({ ...PROFILE })),
        openProject: (e) => e.openProject(file),
        saveProject: (e) => e.saveProject(),
        importFile: (e) => e.importFile(file),
        runChecks: (e) => e.runChecks('d1'),
        decide: (e) => e.decide({ kind: 'accept_issue', issueId: 'i1', rows: 'all', reason: 'Known.' }),
        installRulePack: (e) => e.installRulePack(file, 'Not a pack.'),
        applyStep: (e) => e.applyStep('d1', { kind: 'select_columns', columnIds: ['c0'] }, 'Wells only.'),
        removeStep: (e) => e.removeStep('d1', 's1', 'Not needed.'),
        compareDatasets: (e) =>
          e.compareDatasets({
            left: { datasetId: 'd1', stage: 'working' },
            right: { datasetId: 'd1', stage: 'output' },
            key: [],
          }),
        productionReport: (e) =>
          e.productionReport({
            datasetId: 'd1',
            settings: { period: 'day', of: null, date: 'c1', series: ['c0'], values: [{ column: 'c2', as: 'total' }] },
          }),
        emissionStatements: (e) =>
          e.emissionStatements({
            datasetId: 'd1',
            settings: { step: 's1', reporter: 'Terminal', cargo: 'c0', details: {}, rows: null },
          }),
        reconcile: (e) => e.reconcile(),
        attribute: (e) => e.attribute(),
        exportData: (e) => e.exportData({ datasetId: 'd1', profile: 'csv' }),
        exportMethane: (e) => e.exportMethane({ output: 'reconciliation-report' }),
        applyRecipe: (e) => e.applyRecipe('d1', file, 'Not a recipe.'),
        recoverProject: (e) => e.recoverProject(),
      };

      // A paused import: the job says so, reads go on, and every change and new job is refused alike.
      const imports = await paused((e) => e.importFile(file));
      await both('the paused import', async (e) => (await e.jobOutcome(id(imports, e))).state);
      await both('the datasets while the import is paused', async (e) => (await e.getProject()).datasets);
      for (const [method, call] of Object.entries(held)) await both(`${method} while an import is paused`, call);
      await both('pausing the import again', (e) => taken(e.pauseJob(id(imports, e))));
      await both('resuming the import', (e) => taken(e.resumeJob(id(imports, e))));
      const [d] = await both('the resumed import', (e) =>
        e.awaitJob<DatasetSummary>({ jobId: id(imports, e), kind: 'import' }),
      );
      expect(d.rowCount).toBe(200_000);
      const [order] = await both('the events of the import', async (e) => eventsOf(e, id(imports, e)));
      expect(order).toEqual(['job.paused', 'job.resumed', 'job.done']);
      await both('resuming an ended job', (e) => taken(e.resumeJob(id(imports, e))));

      // A paused check run commits nothing until it goes on, then ends as an unpaused run does.
      const head = async (e: EngineClient) => (await e.getProject()).auditHead.seq;
      const [before] = await both('the audit before the checks', head);
      const checks = await paused((e) => e.runChecks(d.id));
      await both('the paused check run', async (e) => (await e.jobOutcome(id(checks, e))).state);
      expect((await both('the audit while the checks are paused', head))[0]).toBe(before);
      await both('runChecks while the checks are paused', (e) => e.runChecks(d.id));
      await both('resuming the checks', (e) => taken(e.resumeJob(id(checks, e))));
      await both('the resumed check run', async (e) => {
        const { durationMs: _d, ...run } = await e.awaitJob<CheckSummary>({ jobId: id(checks, e), kind: 'check' });
        return run;
      });
      await both('the issues found', async (e) => (await e.listIssues({ datasetId: d.id, limit: 1000 })).items);

      // A paused import cancelled: it ends as cancelled and adds nothing.
      const [after] = await both('the audit before the cancelled import', head);
      const cancelled = await paused((e) => e.importFile(file));
      await both('cancelling the paused import', (e) => taken(e.cancelJob(id(cancelled, e))));
      for (const e of engines) await reached(e, id(cancelled, e), 'job.cancelled');
      await both('the cancelled import', async (e) => (await e.jobOutcome(id(cancelled, e))).state);
      await both('the events of the cancelled import', async (e) => eventsOf(e, id(cancelled, e)));
      await both('the datasets after the cancelled import', async (e) => (await e.getProject()).datasets.length);
      expect((await both('the audit after the cancelled import', head))[0]).toBe(after);

      // A step does not pause, even once it has ended; neither engine knows a job it never started.
      const [step] = await both('pausing a step', async (e) => {
        const h = await e.applyStep(d.id, { kind: 'select_columns', columnIds: ['c0', 'c2'] }, 'Oil only.');
        const refused = await settled(() => taken(e.pauseJob(h.jobId)));
        await e.awaitJob<StepResult>(h);
        return [refused, await settled(() => taken(e.pauseJob(h.jobId)))];
      });
      expect(step).toEqual([
        {
          code: 'INVALID_INPUT',
          message: 'A step being applied cannot be paused.',
          fix: 'Let it finish, or cancel it.',
        },
        {
          code: 'INVALID_INPUT',
          message: 'A step being applied cannot be paused.',
          fix: 'Let it finish, or cancel it.',
        },
      ]);
      await both('pausing an unknown job', (e) => taken(e.pauseJob('j999')));
      await both('resuming an unknown job', (e) => taken(e.resumeJob('j999')));
    } finally {
      stopNative(nat);
      lite.close();
      rmSync(folder, { recursive: true, force: true });
    }
  }, 180_000);
  it('removes the working folder it made when its host closes it, and leaves one the host named (SAD section 12)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tw-close-'));
    /** An engine whose temporary folder is `root`, which imports a file and is then closed. */
    const session = async (args: string[], folder: (pid: number) => string) => {
      const child = spawn(
        NATIVE_BINARY,
        ['serve', '--recovery', join(root, 'recovery'), '--templates', join(root, 'templates.json'), ...args],
        { env: { ...process.env, TMPDIR: root } },
      );
      const client = new EngineClient(
        stdioTransport({
          readable: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
          write: (bytes) =>
            new Promise<void>((resolve, reject) => child.stdin.write(bytes, (e) => (e ? reject(e) : resolve()))),
        }),
      );
      await client.newProject({ name: 'Closing', profile: { ...PROFILE } });
      const file = { kind: 'path' as const, path: fixturePath('csv_well_daily_golden.csv') };
      await client.awaitJob<DatasetSummary>(await client.importFile(file));
      const workdir = folder(child.pid ?? 0);
      // The data's working copy is there while the engine runs.
      expect(existsSync(join(workdir, 'engine.duckdb'))).toBe(true);
      const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
      client.close();
      child.stdin.end();
      expect(await exited).toBe(0);
      return workdir;
    };
    try {
      const own = await session([], (pid) => join(root, `tracewell-engine-${pid}`));
      expect(existsSync(own)).toBe(false);
      const named = await session(['--workdir', join(root, 'named')], () => join(root, 'named'));
      expect(existsSync(join(named, 'engine.duckdb'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

if (!nativeBuilt) {
  describe('native engine parity', () => {
    it.skip(`needs the native engine: run npm run build:native (looked for ${NATIVE_BINARY})`, () => undefined);
  });
}
