/**
 * The validated export pipeline (SAD section 10.2): plan, write, read back, assemble the package,
 * re-open it and re-verify, and only then report success. On any failure no package is offered.
 */
import { checksumsFile, readZip, sha256Hex, writeZip, type ZipEntryInput } from '@tw/io';
import {
  conventionsText,
  EngineError,
  canonicalJson,
  phaseFields,
  schemas,
  type Assumption,
  type AuditEntry,
  type Msg,
  type AuditSeq,
  type CrsRef,
  type Detection,
  type ExportManifest,
  type ExportProfileId,
  type ExportResult,
  type IsoUtc,
  type Issue,
  type JobProgress,
  type JsonValue,
  type OriginalFileInfo,
  type ProjectId,
  type RulePackRef,
  type Sha256Hex,
  type SignOff,
  type Step,
  type ValidationCheck,
  type CargoFigures,
  type CargoStatement,
  type Conventions,
  tx,
} from '@tw/model';
import { layoutReport, type PdfLayout } from '@tw/formats-pdf';
import { esriWkt } from '@tw/geo';
import { columnDigest, viewDigest, type View } from '@tw/table';
import {
  DEFAULT_LIMITS,
  geometrySource,
  knownCrs,
  planExport,
  type DataKind,
  type ExportLimits,
  type ExportPlan,
} from './plan';
import { BI_FIELDS_HEADER, biColumns, biFieldRows, biRows, powerQuery } from './bi';
import { safeBase, statementFileNames } from './names';
import { headerFor } from './profiles';
import { readBack, type ShapefileParts } from './readback';
import { issuesCsv, renderReadme } from './readme';
import { reportChecksums, reportDoc } from './report';
import type { ReportData } from './report-data';
import { reportFacts, reportFileName, reportWords, reportWorkbookSheets, writeReportWorkbook } from './report-workbook';
import { expectedShape, type ExpectedShape } from './shape';
import { statementChecksums, statementDoc } from './statement';
import type { StatementData } from './statement-data';
import { analyseFgb, expectedFgbGeometries, fgbColumns, fgbCrs, fgbFeatures } from './flatgeobuf';
import {
  GPKG_TABLE,
  analyseGpkg,
  expectedGpkgGeometries,
  gpkgColumns,
  gpkgFeatures,
  gpkgOwnColumns,
  gpkgSrs,
  gpkgSrsRows,
} from './geopackage';
import { expectedKmlGeometries, placemarks } from './kml';
import {
  analyseShapes,
  dbfFields,
  expectedShapes,
  shapeRecords,
  shapeSource,
  type ShapeAnalysis,
  type ShapeSource,
} from './shapefile';
import {
  DEFAULT_WRITERS,
  csvHeader,
  csvRows,
  dataSheet,
  features,
  parquetColumns,
  keyValueSheet,
  logSheet,
  type ExportWriters,
} from './writers';

export interface ExportInput {
  exportId: string;
  baseName: string;
  profile: ExportProfileId;
  at: IsoUtc;
  appVersion: string;
  owner: string;
  project: { id: ProjectId; name: string };
  view: View;
  crs: Detection<CrsRef> | null;
  sources: OriginalFileInfo[];
  rulePacks: RulePackRef[];
  unitRegistry: { version: string; sha256: Sha256Hex };
  steps: Step[];
  stepDescriptions: string[];
  excludedRows: number;
  assumptions: Assumption[];
  issues: Issue[];
  audit: readonly AuditEntry[];
  auditHead: { seq: AuditSeq; hash: Sha256Hex };
  /** CSV data files: prefix an apostrophe to text a spreadsheet would run as a formula. */
  neutralizeFormulas?: boolean;
  /** The project's conventions; the manifest and README state them when at least one is set. */
  conventions?: Conventions;
  /** The dataset's latest sign-off (FR-AUD-04); the manifest and README state it. */
  signOff?: SignOff;
  /** The daily or monthly report, worked out, for that profile (SAD decision D-52). */
  report?: ReportData;
  /** The emissions statements, worked out, for that profile (SAD decision D-57). */
  statements?: StatementData;
  /** Format limits; only tests lower them. */
  limits?: ExportLimits;
}

const encoder = new TextEncoder();

function cancelled(): EngineError {
  return new EngineError('CANCELLED', tx`The export was cancelled.`, tx`Start the export again when you are ready.`);
}

function openIssues(issues: Issue[]): ExportManifest['openIssues'] {
  const out = { error: 0, warning: 0, note: 0 };
  for (const i of issues) if (i.status !== 'resolved') out[i.severity]++;
  return out;
}

function reportRows(input: ExportInput, plan: ExportPlan, shape: ExpectedShape): [string, string][] {
  const open = openIssues(input.issues);
  return [
    ['Project', `${input.project.name} (${input.project.id})`],
    ['Dataset', `${input.view.schema.name} (${input.view.schema.datasetId}), ${input.view.rowCount} rows`],
    ['Export', `${input.exportId}, profile ${input.profile}, created ${input.at} by ${input.owner}`],
    ...input.sources.map((s): [string, string] => ['Source', `${s.name}, ${s.size} bytes, SHA-256 ${s.fileId}`]),
    ...input.rulePacks.map((r): [string, string] => ['Rule pack', `${r.id} ${r.version}, SHA-256 ${r.sha256}`]),
    ['Unit registry', `${input.unitRegistry.version}, SHA-256 ${input.unitRegistry.sha256}`],
    ...input.stepDescriptions.map((d, i): [string, string] => [`Step ${i + 1}`, d]),
    ['Excluded rows', String(input.excludedRows)],
    ...input.assumptions.map((a): [string, string] => [
      'Assumption',
      `${a.columnId ?? 'dataset'} ${a.property} = ${JSON.stringify(a.value)} (${a.confidence})`,
    ]),
    ['Open issues', `errors ${open.error}, warnings ${open.warning}, notes ${open.note}`],
    ...plan.substitutions.map((s): [string, string] => [s.ruleId, `${s.what}. ${s.why} ${s.instead}`]),
    ...shape.columns.map((c): [string, string] => [`Column digest ${c.header}`, c.sha256]),
  ];
}

/** The report to export; the engine works it out before it exports one. */
function reportOf(input: ExportInput): ReportData {
  if (input.report !== undefined) return input.report;
  throw new EngineError('INTERNAL', tx`The report to export was not worked out.`, tx`Report this problem.`);
}

/** The statements to export, each of a cargo that has all its values; the engine works them out before it exports them. */
function statedOf(input: ExportInput): { data: StatementData; cargoes: StatedCargo[] } {
  const data = input.statements;
  const stated = data?.statements.cargoes.flatMap((c) => (c.figures === null ? [] : [c])) ?? [];
  if (data === undefined || stated.length === 0 || stated.length < data.statements.cargoes.length) {
    throw new EngineError('INTERNAL', tx`The statements to export were not worked out.`, tx`Report this problem.`);
  }
  const names = statementFileNames(stated);
  return { data, cargoes: stated.map((cargo, i) => ({ file: names[i] as string, cargo })) };
}

/** A cargo with its figures, and the file its statement is in. */
interface StatedCargo {
  file: string;
  cargo: CargoStatement & { figures: CargoFigures };
}

interface WrittenFile {
  path: string;
  kind: DataKind;
  bytes: Uint8Array;
  shape: ExpectedShape;
  /** A daily or monthly report's sheets as they were written. */
  report?: ReturnType<typeof reportWorkbookSheets>;
  /** Each emissions statement as it was laid out. */
  statements?: { file: string; layout: PdfLayout }[];
  /** The other files of a data file in several parts: a Shapefile's .shx, .dbf and the rest, or the other statements. */
  companions: { path: string; bytes: Uint8Array }[];
}

/** The CRS of the data and where its geometries come from; the plan has accepted both. */
function shapeSourceOf(input: ExportInput): { code: string; source: ShapeSource } {
  const code = knownCrs(input.crs) as string;
  return { code, source: shapeSource(input.view, code) as ShapeSource };
}

/** Where a Shapefile's shapes come from and what they make; the plan has accepted them. */
function shapesOf(input: ExportInput): { code: string; source: ShapeSource; shapes: ShapeAnalysis } {
  const { code, source } = shapeSourceOf(input);
  return { code, source, shapes: analyseShapes(input.view, source) };
}

function* rowValues(view: View, columns: string[]) {
  for (const r of view.rows()) yield columns.map((c) => view.value(r, c));
}

function writeFiles(input: ExportInput, plan: ExportPlan, writers: ExportWriters): WrittenFile[] {
  const view = input.view;
  return plan.dataFiles.map((f): WrittenFile => {
    const shape = expectedShape(view, f.columns);
    const one = { ...f, shape, companions: [] };
    switch (f.kind) {
      case 'shapefile': {
        const { code, source, shapes } = shapesOf(input);
        const fields = dbfFields(
          view,
          f.columns.map((id) => view.columnSchema(id)),
        );
        const written = writers.shapefile({
          shapeType: shapes.shapeType,
          z: shapes.z,
          records: shapeRecords(view, source, shapes),
          fields,
          rows: rowValues(view, f.columns),
          at: input.at,
        });
        const fieldList = writers.csv(
          ['field', 'name', 'unit', 'type'],
          fields.map((x) => [x.name, x.column.name, x.column.unit.value ?? '', x.column.type.value]),
        );
        return {
          ...one,
          bytes: written.shp,
          companions: [
            { path: 'data.shx', bytes: written.shx },
            { path: 'data.dbf', bytes: written.dbf },
            { path: 'data.prj', bytes: encoder.encode(esriWkt(code) ?? '') },
            { path: 'data.cpg', bytes: encoder.encode('UTF-8') },
            { path: 'data.fields.csv', bytes: fieldList },
          ],
        };
      }
      case 'kml': {
        const source = geometrySource(view) ?? 'latlon';
        const columns = f.columns.map((id) => view.columnSchema(id));
        return { ...one, bytes: writers.kml(view.schema.name, placemarks(view, source, columns)) };
      }
      case 'flatgeobuf': {
        const { code, source } = shapeSourceOf(input);
        const a = analyseFgb(view, source);
        const columns = f.columns.map((id) => view.columnSchema(id));
        const header = {
          name: view.schema.name,
          envelope: a.envelope,
          geometryType: a.geometryType,
          hasZ: a.hasZ,
          columns: fgbColumns(columns),
          featuresCount: view.rowCount,
          crs: fgbCrs(code),
        };
        return { ...one, bytes: writers.flatgeobuf(header, fgbFeatures(view, source, columns)) };
      }
      case 'geopackage': {
        const { code, source } = shapeSourceOf(input);
        const a = analyseGpkg(view, source);
        const columns = f.columns.map((id) => view.columnSchema(id));
        const srs = gpkgSrs(code);
        if (srs === null)
          throw new EngineError('INTERNAL', tx`No description of ${code} to write.`, tx`Report this problem.`);
        const fields = gpkgColumns(columns);
        const own = gpkgOwnColumns(fields.map((c) => c.name));
        const header = {
          table: GPKG_TABLE,
          identifier: view.schema.name,
          lastChange: input.at,
          srs: gpkgSrsRows(srs),
          srsId: srs.id,
          fidColumn: own.fid,
          geometryColumn: own.geom,
          geometryType: a.geometryType,
          z: a.z,
          extent: a.extent,
          columns: fields,
          features: view.rowCount,
        };
        return { ...one, bytes: writers.geopackage(header, gpkgFeatures(view, source, columns, a.z)) };
      }
      case 'pdf':
        return { ...one, bytes: writers.pdf(reportLayout(input)) };
      case 'csv':
        return {
          ...one,
          bytes: writers.csv(csvHeader(view, f.columns), csvRows(view, f.columns, input.neutralizeFormulas === true)),
        };
      case 'bi': {
        const columns = biColumns(f.columns.map((id) => view.columnSchema(id)));
        return {
          ...one,
          bytes: writers.bi(
            columns.map((c) => c.header),
            biRows(view, f.columns),
          ),
          companions: [
            { path: 'fields.csv', bytes: writers.bi(BI_FIELDS_HEADER, biFieldRows(columns)) },
            { path: 'data.pq', bytes: writers.script(powerQuery(columns)) },
          ],
        };
      }
      case 'parquet':
        return { ...one, bytes: writers.parquet(parquetColumns(view, f.columns)) };
      case 'geojson': {
        const source = geometrySource(view) ?? 'latlon';
        return { ...one, bytes: writers.geojson(features(view, source)) };
      }
      case 'report': {
        const data = reportOf(input);
        const facts = [...reportFacts(data), ...reportRows(input, plan, expectedShape(view))];
        const report = reportWorkbookSheets(data, facts, input.audit);
        const title = `${view.schema.name}: ${reportWords(data.report.settings)}`;
        const book = { created: input.at, creator: input.owner, title };
        return { ...one, report, bytes: writeReportWorkbook(report.sheets, book, writers) };
      }
      case 'statements': {
        const { data, cargoes } = statedOf(input);
        const digest = viewDigest(view).sha256;
        const statements = cargoes.map(({ file, cargo }) => ({
          file,
          layout: layoutReport(statementDoc(input, data, cargo, digest)),
        }));
        const written = statements.map((s) => ({ path: s.file, bytes: writers.pdf(s.layout) }));
        const [first, ...companions] = written;
        return { ...one, statements, bytes: first?.bytes ?? new Uint8Array(0), companions };
      }
      case 'xlsx': {
        const sheets = [
          ...(f.columns.length > 0 ? [dataSheet(view, f.columns)] : []),
          keyValueSheet('Report', reportRows(input, plan, expectedShape(view))),
          logSheet(input.audit),
        ];
        return {
          ...one,
          bytes: writers.xlsx({ sheets, created: input.at, creator: input.owner, title: input.view.schema.name }),
        };
      }
    }
  });
}

/** The report's layout: the document of every column of the output, laid out (SAD decision D-25). */
function reportLayout(input: ExportInput) {
  return layoutReport(reportDoc(input, expectedShape(input.view).columns, viewDigest(input.view).sha256));
}

/** The files of a written data file, as a reader finds them by path. */
function partsOf(file: WrittenFile): (path: string) => Uint8Array | undefined {
  return (path) => (path === file.path ? file.bytes : file.companions.find((c) => c.path === path)?.bytes);
}

async function validateFile(
  file: WrittenFile,
  read: (path: string) => Uint8Array | undefined,
  input: ExportInput,
): Promise<ValidationCheck[]> {
  const bytes = read(file.path) ?? new Uint8Array(0);
  switch (file.kind) {
    case 'kml':
      return readBack.kml(bytes, file.shape, file.path, {
        documentName: input.view.schema.name,
        geometrySha256: columnDigest(expectedKmlGeometries(input.view, geometrySource(input.view) ?? 'latlon')),
      });
    case 'flatgeobuf': {
      const { code, source } = shapeSourceOf(input);
      const a = analyseFgb(input.view, source);
      return readBack.flatgeobuf(bytes, file.shape, file.path, {
        name: input.view.schema.name,
        geometryType: a.geometryType,
        hasZ: a.hasZ,
        crs: fgbCrs(code),
        geometrySha256: columnDigest(expectedFgbGeometries(input.view, source)),
      });
    }
    case 'geopackage': {
      const { code, source } = shapeSourceOf(input);
      const a = analyseGpkg(input.view, source);
      return readBack.geopackage(bytes, file.shape, file.path, {
        identifier: input.view.schema.name,
        lastChange: input.at,
        srs: gpkgSrs(code),
        ...gpkgOwnColumns(file.shape.columns.map((c) => c.header)),
        geometryType: a.geometryType,
        z: a.z,
        geometrySha256: columnDigest(expectedGpkgGeometries(input.view, source, a.z)),
      });
    }
    case 'shapefile': {
      const { code, source, shapes } = shapesOf(input);
      const parts: ShapefileParts = {
        shp: read('data.shp'),
        shx: read('data.shx'),
        dbf: read('data.dbf'),
        prj: read('data.prj'),
        cpg: read('data.cpg'),
        fields: read('data.fields.csv'),
      };
      return readBack.shapefile(parts, file.shape, {
        prj: esriWkt(code) ?? '',
        shapeType: shapes.shapeType,
        geometrySha256: columnDigest(expectedShapes(input.view, source, shapes)),
      });
    }
    case 'pdf': {
      const columns = expectedShape(input.view).columns;
      const digest = viewDigest(input.view).sha256;
      return readBack.pdf(bytes, file.path, {
        layout: reportLayout(input),
        checksums: reportChecksums(input, columns, digest),
      });
    }
    case 'statements': {
      const { data } = statedOf(input);
      const checksums = statementChecksums(input, data, viewDigest(input.view).sha256);
      return readBack.statements(
        (file.statements ?? []).map((s) => ({ ...s, bytes: read(s.file) ?? new Uint8Array(0) })),
        checksums,
      );
    }
    case 'csv':
      return readBack.csv(bytes, file.shape, file.path, { neutralized: input.neutralizeFormulas === true });
    case 'bi':
      return readBack.bi(
        { csv: read(file.path), fields: read('fields.csv'), script: read('data.pq') },
        file.shape,
        file.path,
        {
          columns: biColumns(file.shape.columns.map((c) => input.view.columnSchema(c.id))),
        },
      );
    case 'parquet':
      return readBack.parquet(bytes, file.shape, file.path);
    case 'report':
      return readBack.workbook(bytes, file.path, file.report?.sheets ?? [], file.report?.additions);
    case 'xlsx':
      return readBack.xlsx(bytes, file.shape, file.path, {
        expectData: file.shape.columns.length > 0,
        expectedLogRows: input.audit.length,
      });
    case 'geojson': {
      const view = input.view;
      const source = geometrySource(view) ?? 'latlon';
      const lat = view.schema.columns.find((c) => c.role.value === 'latitude');
      const lon = view.schema.columns.find((c) => c.role.value === 'longitude');
      return readBack.geojson(bytes, file.shape, file.path, {
        geometryFrom: source,
        ...(view.schema.geometryColumn === null ? {} : { geometryColumn: view.schema.geometryColumn }),
        ...(lat === undefined ? {} : { latHeader: headerFor(lat) }),
        ...(lon === undefined ? {} : { lonHeader: headerFor(lon) }),
      });
    }
  }
}

export async function buildExport(
  input: ExportInput,
  ctx: { signal: AbortSignal; onProgress(p: JobProgress): void; pausePoint?: () => Promise<void> },
  writers: ExportWriters = DEFAULT_WRITERS,
): Promise<ExportResult> {
  const reported = input.profile === 'production-report' ? reportOf(input).report : null;
  const stated = input.profile === 'emissions-statement' ? statedOf(input) : null;
  const file = reported === null ? stated?.cargoes[0]?.file : reportFileName(reported.settings);
  const plan = planExport(input.view, input.profile, input.crs, {
    limits: input.limits ?? DEFAULT_LIMITS,
    steps: input.steps,
    ...(file === undefined ? {} : { file }),
  });
  if (!plan.available) {
    throw new EngineError(
      'EXPORT_REFUSED',
      plan.reason ?? tx`This export is not available.`,
      plan.fix ?? tx`Choose another export profile.`,
      {
        profile: input.profile,
      },
    );
  }
  // Each stage starts at a pause point (SAD decision D-33): nothing is kept before the export ends.
  const step = async (phase: Msg, done: number): Promise<void> => {
    if (ctx.signal.aborted) throw cancelled();
    ctx.onProgress({ ...phaseFields(phase), done, total: 4, unit: 'items' });
    await ctx.pausePoint?.();
    if (ctx.signal.aborted) throw cancelled();
  };

  await step(tx`Writing`, 0);
  const files = writeFiles(input, plan, writers);
  await Promise.resolve();
  await step(tx`Reading back`, 1);
  const dataChecks = (await Promise.all(files.map((f) => validateFile(f, partsOf(f), input)))).flat();
  const written = files.flatMap((f) => [{ path: f.path, bytes: f.bytes }, ...f.companions]);

  const readmeFile = 'README.txt';
  const auditText = input.audit.map((e) => `${canonicalJson(e as unknown as JsonValue)}\n`).join('');
  const issuesBytes = issuesCsv(input.issues);
  const auditBytes = encoder.encode(auditText);
  const digest = viewDigest(input.view);
  const shape = expectedShape(input.view);
  const entry = (path: string, bytes: Uint8Array, role: ExportManifest['files'][number]['role']) => ({
    path,
    size: bytes.length,
    sha256: sha256Hex(bytes),
    role,
  });
  const validation = { ok: dataChecks.every((c) => c.ok) && dataChecks.length > 0, checks: dataChecks };
  const manifestBase: Omit<ExportManifest, 'files'> = {
    format: 'tracewell-export',
    formatVersion: '0.1',
    exportId: input.exportId,
    createdAt: input.at,
    appVersion: input.appVersion,
    owner: input.owner,
    profile: input.profile,
    project: input.project,
    dataset: {
      id: input.view.schema.datasetId,
      name: input.view.schema.name,
      rowCount: input.view.rowCount,
      partial: input.view.schema.partial,
      columns: shape.columns,
      viewDigest: digest.sha256,
    },
    sources: input.sources,
    rulePacks: input.rulePacks,
    unitRegistry: input.unitRegistry,
    steps: input.steps,
    excludedRows: input.excludedRows,
    openIssues: openIssues(input.issues),
    assumptions: input.assumptions,
    substitutions: plan.substitutions,
    // The Power BI and Tableau profile never neutralises formulas (decision D-41).
    options: { neutralizeFormulas: input.neutralizeFormulas === true && input.profile !== 'bi' },
    ...(reported === null
      ? {}
      : {
          report: {
            settings: structuredClone(reported.settings),
            from: reported.from,
            to: reported.to,
            series: reported.seriesCount,
            rows: reported.rows,
            undated: reported.undated,
            notes: reported.noteCount,
          },
        }),
    ...(stated === null
      ? {}
      : {
          statement: {
            settings: structuredClone(stated.data.statements.settings),
            factors: { ...stated.data.statements.factors },
            cargoes: stated.cargoes.map(({ file, cargo }) => ({
              file,
              row: cargo.row,
              cargo: cargo.cargo,
              figures: structuredClone(cargo.figures),
            })),
          },
        }),
    ...(input.conventions === undefined || conventionsText(input.conventions) === null
      ? {}
      : { conventions: structuredClone(input.conventions) }),
    ...(input.signOff === undefined ? {} : { signOff: structuredClone(input.signOff) }),
    validation,
    auditHead: input.auditHead,
  };
  const dataFiles = written.map((f) => entry(f.path, f.bytes, 'data'));
  // The README lists the data files; the other files are written after it.
  const readmeBytes = encoder.encode(renderReadme({ ...manifestBase, files: dataFiles }, input.stepDescriptions));
  const manifest: ExportManifest = {
    ...manifestBase,
    files: [
      ...dataFiles,
      entry(readmeFile, readmeBytes, 'readme'),
      entry('audit.jsonl', auditBytes, 'audit'),
      entry('issues.csv', issuesBytes, 'issues'),
    ],
  };
  const checkedManifest = schemas.exportManifest.safeParse(manifest);
  if (!checkedManifest.success) {
    throw new EngineError(
      'INTERNAL',
      tx`The export manifest is not valid: ${checkedManifest.error.issues[0]?.message ?? 'invalid'}.`,
      tx`Report this problem; the export was not written.`,
    );
  }
  const manifestBytes = encoder.encode(`${canonicalJson(manifest as unknown as JsonValue)}\n`);

  await step(tx`Packaging`, 2);
  const entries: ZipEntryInput[] = [
    ...written.map((f) => ({ path: f.path, data: f.bytes })),
    { path: readmeFile, data: readmeBytes },
    { path: 'manifest.json', data: manifestBytes },
    { path: 'audit.jsonl', data: auditBytes },
    { path: 'issues.csv', data: issuesBytes },
  ];
  const sums = checksumsFile(entries.map((e) => ({ path: e.path, sha256: sha256Hex(e.data) })));
  const zip = writeZip([...entries, { path: 'CHECKSUMS.sha256', data: encoder.encode(sums) }], { sort: true });

  await step(tx`Verifying the package`, 3);
  const packageChecks = readBack.package(zip, manifest);
  const reopened = readZip(zip);
  const insideChecks = (
    await Promise.all(
      files.map((f) =>
        reopened.has(f.path)
          ? validateFile(f, (p) => (reopened.has(p) ? reopened.read(p) : undefined), input)
          : Promise.resolve<ValidationCheck[]>([]),
      ),
    )
  ).flat();
  const checks = [
    ...dataChecks,
    ...packageChecks,
    ...insideChecks.map((c) => ({ ...c, file: `package:${c.file ?? ''}` })),
  ];
  const ok = checks.every((c) => c.ok);
  ctx.onProgress({ ...phaseFields(tx`Done`), done: 4, total: 4, unit: 'items' });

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
