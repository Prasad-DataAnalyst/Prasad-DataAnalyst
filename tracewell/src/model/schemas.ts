/**
 * Zod schemas for every persisted or protocol document. Objects are strict: an unknown key is
 * rejected rather than stripped, because stripping would let an edited audit line or manifest
 * verify after the edit. Content rules that need a friendly error code (such as the minimum
 * reason length, REASON_REQUIRED) are the engine's job; these schemas check structure.
 */
import { z } from 'zod';
import type { AuditAction, AuditEntry } from './audit';
import {
  COMBUSTION_TEMPERATURES,
  ENERGY_UNITS,
  METERING_TEMPERATURES,
  STANDARD_CONDITIONS,
  TONNE_ENERGY_UNITS,
  type Conventions,
  type EnergyUnit,
  type StandardConditions,
  type TonneEnergyUnit,
} from './conventions';
import { BOIL_OFF_OUTPUTS } from './boil-off';
import {
  EMISSION_GASES,
  EMISSION_OUTPUTS,
  EMISSION_PLACES,
  EMISSION_STAGES,
  EMISSION_TABLES,
  MARINE_FUELS,
  MAX_EMISSION_NOTE,
  MAX_EMISSION_SOURCES,
  MOST_CO2_PER_FUEL,
  WARMING_POTENTIAL_SETS,
} from './emissions';
import { GAS_PROPERTIES, GAS_SHARE_UNITS, MAX_GAS_TOLERANCE } from './gas';
import type { AttributionSettings } from './attribution';
import type { Confidence } from './detection';
import type { OverridableProperty, Decision } from './decisions';
import type {
  ExportManifest,
  ExportProfileId,
  MethaneExportManifest,
  MethaneOutputId,
  ValidationCheck,
} from './export';
import type { ImportNoteCode } from './formats';
import type { BBox, JsonValue } from './ids';
import { isJsonValue, MAX_JSON_DEPTH, withinDepth } from './json';
import { members } from './literals';
import { LNG_ENERGY_UNITS, LNG_OUTPUTS, LNG_TRANSFERS, LNG_VAPOUR_GASES } from './lng';
import {
  METHANE_ROLE_KINDS,
  RUN_THRESHOLDS,
  SPATIAL_SCALES,
  TECHNOLOGY_ID,
  TECHNOLOGY_PLATFORMS,
  TEMPORAL_COVERAGES,
  type MethaneRole,
  type MethaneRoleKind,
  type MethaneTechnology,
  type RunCondition,
  type RunSignal,
  type RunThreshold,
  type SpatialScale,
  type TechnologyPlatform,
  type TemporalCoverage,
} from './methane';
import { METHOD_CATEGORIES, METHOD_FUNCTIONS, type MethodRegisterFile } from './methods';
import type { ZoneDef, ZoneOffset, ZoneRegistryFile } from './zones';
import type { ProjectManifest } from './project';
import {
  INVESTIGATION_CAUSES,
  type Investigation,
  type InvestigationCause,
  type ReconciliationDataset,
  type ReconciliationSettings,
} from './reconciliation';
import type { CheckSpec, RuleCategory, RulePack, Severity } from './rules';
import type { ColumnRole, DateFormat, QuantityKind, SourceFormat, TimezoneMode } from './schema';
import type { AggregationMethod, Calculation, CalculationOp, Predicate, ResampleInterval, StepInput } from './steps';
import type { Recipe } from './recipes';
import type { ReportBasis } from './report';
import { ROLES, SIGN_OFF_STATUSES } from './review';
import { CARGO_DETAILS } from './statement';
import type { MappingTemplate } from './templates';
import type { UnitConvention, UnitDef } from './units';
import { isDateText, isDateTimeText, type Geometry, type LogicalType } from './values';

// ---------------------------------------------------------------------------------------------
// Literal lists, proven complete against the model's unions

const LOGICAL_TYPES = members<LogicalType>()([
  'string',
  'integer',
  'number',
  'boolean',
  'date',
  'datetime',
  'geometry',
]);
const COLUMN_ROLES = members<ColumnRole>()([
  'measure',
  'id',
  'time',
  'latitude',
  'longitude',
  'easting',
  'northing',
  'geometry',
  'unit',
  'text',
  'quality',
]);
const DATE_FORMATS = members<DateFormat>()([
  'iso',
  'dmy',
  'mdy',
  'ymd-slash',
  'd-mon-y',
  'excel-serial',
  'unix-s',
  'unix-ms',
]);
const TIMEZONE_MODES = members<TimezoneMode>()(['utc', 'offset', 'naive-assumed-utc']);
const SOURCE_FORMATS = members<SourceFormat>()([
  'csv',
  'tsv',
  'xlsx',
  'geojson',
  'json',
  'parquet',
  'flatgeobuf',
  'kml',
  'shapefile',
  'geopackage',
  'geotiff',
]);
const QUANTITY_KINDS = members<QuantityKind>()([
  'length',
  'area',
  'volume',
  'std_volume',
  'mass',
  'mass_co2e',
  'time',
  'temperature',
  'temperature_diff',
  'pressure_abs',
  'pressure_gauge',
  'pressure_diff',
  'energy',
  'calorific_mass',
  'calorific_volume',
  'calorific_std_volume',
  'calorific_molar',
  'mass_per_energy',
  'co2e_per_energy',
  'power',
  'density',
  'std_density',
  'molar_mass',
  'mass_rate',
  'volume_rate',
  'std_volume_rate',
  'energy_rate',
  'fraction',
  'fraction_rate',
  'velocity',
  'dimensionless',
]);
const UNIT_CONVENTIONS = members<UnitConvention>()([
  'gauge',
  'std-60F-14.696psia',
  'std-15C-101.325kPa',
  'std-0C-101.325kPa',
  'std-20C-101.325kPa',
]);
const CONFIDENCES = members<Confidence>()(['high', 'medium', 'low']);
const SEVERITIES = members<Severity>()(['error', 'warning', 'note']);
const RULE_CATEGORIES = members<RuleCategory>()([
  'completeness',
  'uniqueness',
  'validity',
  'range',
  'units',
  'time',
  'spatial',
  'import',
  'project',
  'export',
]);
const IMPORT_NOTE_CODES = members<ImportNoteCode>()(['TW-IMP-001', 'TW-IMP-002', 'TW-IMP-003', 'TW-IMP-004']);

/** Check primitives that take no parameters. */
type SimpleCheckKind = Exclude<
  CheckSpec,
  { kind: 'ts_gap' | 'flatline' | 'spike' | 'import_note' | 'source_quality' | 'site_sampling' | 'site_follow_up' }
>['kind'];
const SIMPLE_CHECK_KINDS = members<SimpleCheckKind>()([
  'not_null',
  'duplicate_rows',
  'duplicate_key',
  'type_conformance',
  'below_detection_limit',
  'physical_range',
  'null_marker',
  'unit_known',
  'unit_consistent',
  'ts_duplicate',
  'ts_order',
  'tz_specified',
  'date_ambiguous',
  'clock_change',
  'geometry_valid',
  'coord_range',
  'latlon_swapped',
  'within_area',
  'crs_wgs84',
  'geometry_present',
  'system',
  'site_threshold',
  'site_screening',
]);

const RESAMPLE_INTERVALS = members<ResampleInterval>()(['hour', 'day', 'week', 'month', 'quarter', 'year']);
const AGGREGATION_METHODS = members<AggregationMethod>()([
  'sum',
  'mean',
  'min',
  'max',
  'first',
  'last',
  'count',
  'time_mean',
  'time_total',
  'time_covered',
]);
const CALCULATION_OPS = members<CalculationOp>()(['add', 'subtract', 'multiply', 'divide']);

const AUDIT_ACTIONS = members<AuditAction>()([
  'project.create',
  'source.add',
  'detection.assume',
  'detection.override',
  'check.run',
  'cell.edit',
  'issue.accept',
  'issue.comment',
  'issue.assign',
  'rows.exclude',
  'step.apply',
  'step.remove',
  'entry.revert',
  'project.area',
  'project.conventions',
  'contract.set',
  'dataset.contract',
  'dataset.place',
  'project.technology',
  'dataset.methane',
  'project.reconciliation',
  'project.investigation',
  'project.attribution',
  'rulepack.install',
  'rulepack.update',
  'dataset.signoff',
  'export.create',
  'project.save',
  'recipe.apply',
]);
const OVERRIDABLE_PROPERTIES = members<OverridableProperty>()([
  'name',
  'type',
  'unit',
  'role',
  'nullMarkers',
  'dateFormat',
  'timezone',
  'crs',
  'encoding',
  'delimiter',
  'decimalSeparator',
  'headerRows',
  'skipLines',
  'sheet',
  'tableIndex',
  'sheets',
  'totals',
]);
const EXPORT_PROFILE_IDS = members<ExportProfileId>()([
  'excel',
  'production-report',
  'emissions-statement',
  'csv',
  'bi',
  'parquet',
  'geojson',
  'shapefile',
  'kml',
  'flatgeobuf',
  'geopackage',
  'pdf',
]);
const REPORT_BASES = members<ReportBasis>()(['total', 'mean', 'last']);
const VALIDATION_CHECK_IDS = members<ValidationCheck['id']>()([
  'RB-OPEN',
  'RB-ROWS',
  'RB-HEADER',
  'RB-VALUES',
  'RB-CSV-ENCODING',
  'RB-XLSX-TYPES',
  'RB-XLSX-STRUCTURE',
  'RB-XLSX-VALUES',
  'RB-REPORT-TOTALS',
  'RB-GEOJSON-STRUCTURE',
  'RB-SHP-STRUCTURE',
  'RB-SHP-GEOMETRY',
  'RB-KML-STRUCTURE',
  'RB-KML-GEOMETRY',
  'RB-FGB-STRUCTURE',
  'RB-FGB-GEOMETRY',
  'RB-GPKG-STRUCTURE',
  'RB-GPKG-GEOMETRY',
  'RB-PARQUET-TYPES',
  'RB-PDF-STRUCTURE',
  'RB-PDF-TEXT',
  'RB-PDF-CONTENT',
  'RB-JSON-CONTENT',
  'RB-BI-FIELDS',
  'RB-BI-SCRIPT',
  'RB-PKG-CHECKSUMS',
  'RB-PKG-CONTENTS',
]);
const EXPORT_FILE_ROLES = members<ExportManifest['files'][number]['role']>()([
  'data',
  'readme',
  'audit',
  'issues',
  'manifest',
]);
const METHANE_OUTPUT_IDS = members<MethaneOutputId>()(['reconciliation-report', 'ogmp-workbook', 'verifier-package']);
const METHANE_FILE_ROLES = members<MethaneExportManifest['files'][number]['role']>()([
  'report',
  'workbook',
  'reconciliation',
  'technologies',
  'rows',
  'original',
  'readme',
  'audit',
]);
const RECONCILIATION_USES = members<ReconciliationDataset['use']>()([
  'inventory',
  'measurements',
  'screening',
  'operations',
  'unused',
]);

// ---------------------------------------------------------------------------------------------
// Scalars

const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:)/;
/** Line breaks cannot be listed in CHECKSUMS.sha256; a backslash is a Windows separator. */
const UNLISTABLE = /[\\\n\r]/;
/** In a 'u' regex a well-formed surrogate pair is one code point, so this matches only lone halves. */
const LONE_SURROGATE = /\p{Surrogate}/u;

/**
 * A relative ZIP entry path that cannot escape the package or name a directory, and that the io ZIP
 * writer and CHECKSUMS.sha256 both accept. A lone surrogate has no UTF-8 form, so the name written
 * would differ from the name listed.
 */
function isPackagePath(p: string): boolean {
  if (ABSOLUTE_PATH.test(p) || UNLISTABLE.test(p) || p.includes('\u0000') || LONE_SURROGATE.test(p)) return false;
  return p.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

const nonEmpty = z.string().min(1);
const positive = z.number().positive();
const count = z.int().min(0);
const rowId = z.int().min(0);
const auditSeq = z.int().min(1);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/, 'Expected a SHA-256 digest: 64 lowercase hex characters.');
// The same checks canonicalCell applies, so a value these schemas accept can always be digested.
const isoUtc = z.string().refine(isDateTimeText, 'Expected a UTC instant written as YYYY-MM-DDTHH:mm:ss.sssZ.');
const calendarDate = z.string().refine(isDateText, 'Expected a calendar date written as YYYY-MM-DD.');
/** Semantic Versioning 2.0.0 without build metadata: no leading zeros, so each version has one spelling. */
const semver = z
  .string()
  .regex(
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
    'Expected a version written as MAJOR.MINOR.PATCH, without leading zeros.',
  );
const packagePath = z.string().refine(isPackagePath, 'Expected a relative path inside the package.');

const projectId = z.string().regex(/^p_[0-9a-f]{16}$/, "Expected a project ID: 'p_' and 16 lowercase hex characters.");
const datasetId = z.string().regex(/^d[1-9]\d*$/, "Expected a dataset ID such as 'd1'.");
const columnId = z.string().regex(/^c(?:0|[1-9]\d*)(?:~[^\s~]+)*$/, "Expected a column ID such as 'c3' or 'c3~kPa'.");
const issueId = z.string().regex(/^I-[0-9a-f]{12}$/, "Expected an issue ID: 'I-' and 12 lowercase hex characters.");
const stepId = z.string().regex(/^s[1-9]\d*$/, "Expected a step ID such as 's1'.");
const exportId = z.string().regex(/^e_[0-9a-f]{8}$/, "Expected an export ID: 'e_' and 8 lowercase hex characters.");

// Not z.json(): it rebuilds objects and drops an own '__proto__' key, so a parsed audit line would
// no longer hash as written, and it lets a reference cycle through. This checks in place instead.
const json: z.ZodType<JsonValue> = z.custom<JsonValue>(
  isJsonValue,
  'Expected a JSON value: null, a boolean, a finite number, a string, an array or a plain object.',
);

const longitude = z.number().min(-180).max(180);
const latitude = z.number().min(-90).max(90);
/** RFC 7946 section 5.2: a west edge east of the east edge means the box crosses the antimeridian. */
const bbox: z.ZodType<BBox> = z
  .tuple([longitude, latitude, longitude, latitude])
  .refine(
    ([, south, , north]) => south <= north,
    'The south edge of a bounding box cannot lie north of its north edge.',
  );

// ---------------------------------------------------------------------------------------------
// Conventions

const conventions: z.ZodType<Conventions> = z.strictObject({
  standardConditions: z.enum(STANDARD_CONDITIONS as [StandardConditions, ...StandardConditions[]]).nullable(),
  energyUnit: z.enum(ENERGY_UNITS as [EnergyUnit, ...EnergyUnit[]]).nullable(),
  combustionTemperature: z
    .number()
    .refine((t) => COMBUSTION_TEMPERATURES.includes(t), 'Expected a combustion reference temperature of ISO 6976.')
    .nullable(),
  meteringTemperature: z
    .number()
    .refine((t) => METERING_TEMPERATURES.includes(t), 'Expected a metering reference temperature of ISO 6976.')
    .nullable(),
  tonneToEnergy: z
    .strictObject({
      factor: z.number().positive(),
      unit: z.enum(TONNE_ENERGY_UNITS as [TonneEnergyUnit, ...TonneEnergyUnit[]]),
      source: z
        .string()
        .max(200)
        .refine((s) => s.trim() !== '', 'Expected the source of the factor.'),
    })
    .nullable(),
});

// ---------------------------------------------------------------------------------------------
// Methane technologies (the engines check them further: technologyProblem)

const methaneTechnology: z.ZodType<MethaneTechnology> = z.strictObject({
  id: z.string().regex(TECHNOLOGY_ID, 'Expected 1 to 40 lowercase letters, digits and hyphens.'),
  name: z.string().min(1),
  platform: z.enum(TECHNOLOGY_PLATFORMS as [TechnologyPlatform, ...TechnologyPlatform[]]),
  temporalCoverage: z.enum(TEMPORAL_COVERAGES as [TemporalCoverage, ...TemporalCoverage[]]),
  scale: z.enum(SPATIAL_SCALES as [SpatialScale, ...SpatialScale[]]),
  detectionThreshold: z.strictObject({ low: z.number().positive(), high: z.number().positive() }).nullable(),
  quantificationUncertainty: z.number().positive().nullable(),
  siteLevel: z.boolean(),
  references: z.array(z.string()),
  note: z.string(),
});

/** What counts as running in a run signal (the engines check it further: methaneRoleProblem). */
const runCondition: z.ZodType<RunCondition> = z.discriminatedUnion('test', [
  z.strictObject({
    test: z.literal('states'),
    running: z.array(z.string().min(1)),
    stopped: z.array(z.string().min(1)),
  }),
  z.strictObject({
    test: z.enum(RUN_THRESHOLDS as [RunThreshold, ...RunThreshold[]]),
    value: z.number(),
    unit: z.string().min(1).nullable(),
  }),
]);

/** Readings that say when a site's equipment ran. */
const runSignal: z.ZodType<RunSignal> = z.strictObject({
  column: z.string().min(1),
  equipment: z.string().min(1).nullable(),
  condition: runCondition,
});

/** A dataset's methane role (the engines check it against the dataset and the library). */
const methaneRole: z.ZodType<MethaneRole> = z.strictObject({
  kind: z.enum(METHANE_ROLE_KINDS as [MethaneRoleKind, ...MethaneRoleKind[]]),
  site: z.string().min(1).nullable(),
  asset: z.string().min(1).nullable(),
  source: z.string().min(1).nullable(),
  rate: z.string().min(1).nullable(),
  uncertainty: z.string().min(1).nullable(),
  time: z.string().min(1).nullable(),
  hours: z.string().min(1).nullable(),
  wind: z.string().min(1).nullable(),
  technology: z.string().regex(TECHNOLOGY_ID, 'Expected a technology ID.').nullable(),
  signal: runSignal.exactOptional(),
});

/** A reconciliation's settings (the engines check them further: reconciliationProblem). */
const reconciliationSettings: z.ZodType<ReconciliationSettings> = z.strictObject({
  from: z.string(),
  to: z.string(),
  inventoryUncertainty: z.number().positive(),
  iterations: z.number().int(),
  seed: z.number().int().nonnegative(),
});

/** An attribution's settings (the engines check them further: attributionProblem). */
const attributionSettings: z.ZodType<AttributionSettings> = z.strictObject({
  radius: z.number().positive(),
  near: z.number().nonnegative(),
  windTolerance: z.number().positive(),
});

/** An investigation of a site (the engines check it further: investigationProblem). */
const investigation: z.ZodType<Investigation> = z.strictObject({
  site: z.string(),
  cause: z.enum(INVESTIGATION_CAUSES as [InvestigationCause, ...InvestigationCause[]]),
  explanation: z.string(),
  adjustment: z.number(),
  uncertainty: z.number().nullable(),
});

// ---------------------------------------------------------------------------------------------
// Values

const position = z.array(z.number()).min(2);
const geometry: z.ZodType<Geometry> = z.lazy(() =>
  z.union([
    z.strictObject({ type: z.literal('Point'), coordinates: position }),
    z.strictObject({ type: z.enum(['MultiPoint', 'LineString']), coordinates: z.array(position) }),
    z.strictObject({ type: z.enum(['MultiLineString', 'Polygon']), coordinates: z.array(z.array(position)) }),
    z.strictObject({ type: z.literal('MultiPolygon'), coordinates: z.array(z.array(z.array(position))) }),
    z.strictObject({ type: z.literal('GeometryCollection'), geometries: z.array(geometry) }),
  ]),
);
const dateCell = z.strictObject({ date: calendarDate });
const dateTimeCell = z.strictObject({ datetime: isoUtc });
const cellValue = z.union([
  z.null(),
  z.string(),
  z.number(),
  z.boolean(),
  dateCell,
  dateTimeCell,
  z.strictObject({ geometry }),
]);

// ---------------------------------------------------------------------------------------------
// Uniqueness refinements

function duplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of values) (seen.has(value) ? repeated : seen).add(value);
  return [...repeated];
}

/** Adds one issue per repeated key at `path`, so a manifest cannot list the same thing twice. */
function requireUnique<T>(path: string, key: (item: T) => string) {
  return (items: readonly T[], ctx: z.RefinementCtx): void => {
    for (const value of duplicates(items.map(key))) {
      ctx.addIssue({ code: 'custom', path: [path], message: `Duplicate ${path} entry: ${value}.` });
    }
  };
}

// ---------------------------------------------------------------------------------------------
// Audit entry

const conversionMethod = z.strictObject({
  from: nonEmpty,
  to: nonEmpty,
  fromFactor: positive,
  fromOffset: z.number(),
  toFactor: positive,
  toOffset: z.number(),
  formula: nonEmpty,
  source: nonEmpty,
  registryVersion: nonEmpty,
});

const actor = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user'), profileId: nonEmpty, name: nonEmpty, role: z.enum(ROLES) }),
  z.strictObject({ kind: z.literal('system'), component: z.enum(['detector', 'engine']) }),
]);

const auditTarget = z.strictObject({
  datasetId: datasetId.exactOptional(),
  rowId: rowId.exactOptional(),
  columnId: columnId.exactOptional(),
  issueId: issueId.exactOptional(),
  stepId: stepId.exactOptional(),
  seq: auditSeq.exactOptional(),
  fileId: sha256.exactOptional(),
  locator: z.string().exactOptional(),
});

const auditEntry = z.strictObject({
  seq: auditSeq,
  at: isoUtc,
  actor,
  action: z.enum(AUDIT_ACTIONS),
  target: auditTarget,
  old: json.exactOptional(),
  new: json.exactOptional(),
  reason: z.string().exactOptional(),
  method: conversionMethod.exactOptional(),
  rule: z.strictObject({ id: nonEmpty, version: semver }).exactOptional(),
  payload: json.exactOptional(),
  prev: sha256,
  hash: sha256,
});

// ---------------------------------------------------------------------------------------------
// Rule-pack

// A selector names at least one filter and no filter is an empty list. Both {} and { roles: [] }
// could be read as "every column" or as "no column", and the two engines must not disagree on it.
const columnSelector = z.union([
  z.strictObject({ dataset: z.literal(true) }),
  z
    .strictObject({
      roles: z.array(z.enum(COLUMN_ROLES)).min(1).exactOptional(),
      types: z.array(z.enum(LOGICAL_TYPES)).min(1).exactOptional(),
      quantities: z.array(z.enum(QUANTITY_KINDS)).min(1).exactOptional(),
      all: z.literal(true).exactOptional(),
    })
    .refine((s) => Object.keys(s).length > 0, 'Name at least one filter, or use { all: true } for every column.'),
]);

/** A sampling plan's least shares, by increasing size of the population (decision D-39). */
const samplingMinimums = z
  .array(z.strictObject({ sites: z.int().min(1), percent: z.number().min(0).max(100) }))
  .min(1)
  .max(10)
  .refine(
    (m) => m.every((x, i) => i === 0 || (m[i - 1] as { sites: number }).sites < x.sites),
    'List the sizes of population in increasing order, each once.',
  );

const checkSpec = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(SIMPLE_CHECK_KINDS) }),
  z.strictObject({ kind: z.literal('ts_gap'), factor: positive }),
  z.strictObject({ kind: z.literal('flatline'), minRun: z.int().min(2) }),
  z.strictObject({ kind: z.literal('spike'), window: z.int().min(1), k: positive }),
  z.strictObject({ kind: z.literal('source_quality'), level: z.enum(['bad', 'uncertain']) }),
  z.strictObject({ kind: z.literal('import_note'), code: z.enum([...IMPORT_NOTE_CODES, 'TW-IMP-005', 'TW-IMP-006']) }),
  z.strictObject({ kind: z.literal('site_sampling'), minimums: samplingMinimums }),
  z.strictObject({ kind: z.literal('site_follow_up'), minVisits: z.int().min(2).max(1000) }),
]);

const ruleDef = z.strictObject({
  id: nonEmpty,
  version: semver,
  title: nonEmpty,
  category: z.enum(RULE_CATEGORIES),
  severity: z.enum(SEVERITIES),
  appliesTo: columnSelector,
  check: checkSpec,
  message: nonEmpty,
  explanation: nonEmpty,
  source: nonEmpty,
});

const rulePack = z
  .strictObject({
    id: nonEmpty,
    version: semver,
    title: nonEmpty,
    source: nonEmpty,
    conventions: conventions.exactOptional(),
    rules: z.array(ruleDef),
  })
  .superRefine((pack, ctx) => requireUnique<z.output<typeof ruleDef>>('rules', (r) => r.id)(pack.rules, ctx));

// ---------------------------------------------------------------------------------------------
// Steps

const predicateValue = z.union([z.string(), z.number(), z.boolean(), dateCell, dateTimeCell]);
const predicate: z.ZodType<Predicate> = z.lazy(() =>
  z.union([
    z.strictObject({ all: z.array(predicate) }),
    z.strictObject({ any: z.array(predicate) }),
    z.strictObject({ not: predicate }),
    z.strictObject({ column: columnId, op: z.enum(['eq', 'ne', 'lt', 'le', 'gt', 'ge']), value: predicateValue }),
    z.strictObject({ column: columnId, op: z.literal('between'), low: predicateValue, high: predicateValue }),
    z.strictObject({ column: columnId, op: z.literal('in'), values: z.array(z.union([z.string(), z.number()])) }),
    z.strictObject({
      column: columnId,
      op: z.literal('contains'),
      text: z.string(),
      caseSensitive: z.boolean().exactOptional(),
    }),
    z.strictObject({ column: columnId, op: z.enum(['is_null', 'not_null']) }),
    z.strictObject({ bbox, geometry: columnId }),
    z.strictObject({ bbox, lat: columnId, lon: columnId }),
  ]),
);

const convertUnitStep = z.strictObject({
  kind: z.literal('convert_unit'),
  columnId,
  toUnit: nonEmpty,
  mode: z.enum(['replace', 'add_column']),
});
const filterStep = z.strictObject({ kind: z.literal('filter'), predicate, label: z.string().exactOptional() });
const selectColumnsStep = z.strictObject({
  kind: z.literal('select_columns'),
  columnIds: z
    .array(columnId)
    .min(1)
    .refine((ids) => duplicates(ids).length === 0, 'Each column can be selected only once.'),
});

const transformCrsStep = z.strictObject({ kind: z.literal('transform_crs'), toCrs: nonEmpty });

const calculation: z.ZodType<Calculation> = z.lazy(() =>
  z.union([
    z.strictObject({ column: columnId }),
    z.strictObject({ value: z.number().finite() }),
    z.strictObject({ op: z.enum(CALCULATION_OPS), left: calculation, right: calculation }),
  ]),
);

const calculateStep = z.strictObject({ kind: z.literal('calculate'), name: nonEmpty, expression: calculation });

const joinStep = z.strictObject({
  kind: z.literal('join'),
  datasetId,
  keys: z.array(z.strictObject({ left: columnId, right: columnId })).min(1),
  columns: z.array(z.strictObject({ column: columnId, name: nonEmpty })).min(1),
});

const localTimeStep = z.strictObject({
  kind: z.literal('local_time'),
  columnId,
  zone: nonEmpty,
  by: z.array(columnId).refine((ids) => duplicates(ids).length === 0, 'Each series column can be named only once.'),
});

const combustionTemperature = z
  .number()
  .refine((t) => COMBUSTION_TEMPERATURES.includes(t), 'Not a combustion temperature.');
const meteringTemperature = z.number().refine((t) => METERING_TEMPERATURES.includes(t), 'Not a metering temperature.');
/** The composition of a gas or of LNG, and the tolerance of its total. */
const compositionParts = {
  components: z
    .array(z.strictObject({ component: nonEmpty, column: columnId }))
    .min(1)
    .refine((cs) => duplicates(cs.map((c) => c.column)).length === 0, 'Each column can hold only one component.'),
  unit: z.enum(GAS_SHARE_UNITS).exactOptional(),
  tolerance: z.number().min(0).max(MAX_GAS_TOLERANCE),
};

const gasPropertiesStep = z.strictObject({
  kind: z.literal('gas_properties'),
  ...compositionParts,
  rounding: z.number().min(0).exactOptional(),
  combustionTemperature,
  meteringTemperature,
  columns: z
    .array(z.strictObject({ property: z.enum(GAS_PROPERTIES), name: nonEmpty }))
    .min(1)
    .refine((cs) => duplicates(cs.map((c) => c.property)).length === 0, 'Each property can be calculated only once.'),
});

const lngEnergyStep = z.strictObject({
  kind: z.literal('lng_energy'),
  transfer: z.enum(LNG_TRANSFERS),
  volume: z.union([z.strictObject({ transferred: columnId }), z.strictObject({ before: columnId, after: columnId })]),
  quality: z.union([
    z.strictObject({ ...compositionParts, temperature: columnId }),
    z.strictObject({ density: columnId, grossMass: columnId }),
  ]),
  combustionTemperature,
  vapour: z
    .union([
      z.strictObject({ energy: columnId }),
      z.strictObject({
        temperature: columnId,
        pressure: columnId,
        atmosphere: columnId.exactOptional(),
        gas: z.enum(LNG_VAPOUR_GASES),
        meteringTemperature,
      }),
    ])
    .exactOptional(),
  engineRoom: columnId.exactOptional(),
  stated: z
    .strictObject({
      density: columnId.exactOptional(),
      grossMass: columnId.exactOptional(),
      energy: columnId.exactOptional(),
    })
    .exactOptional(),
  energyUnit: z.enum(LNG_ENERGY_UNITS),
  columns: z
    .array(z.strictObject({ output: z.enum(LNG_OUTPUTS), name: nonEmpty }))
    .min(1)
    .refine((cs) => duplicates(cs.map((c) => c.output)).length === 0, 'Each value can be calculated only once.'),
});

const boilOffStep = z.strictObject({
  kind: z.literal('boil_off'),
  readings: z.union([
    z.strictObject({ quantity: columnId, time: columnId, by: z.array(columnId) }),
    z.strictObject({
      before: columnId,
      after: columnId,
      start: columnId.exactOptional(),
      end: columnId.exactOptional(),
    }),
  ]),
  duration: columnId.exactOptional(),
  added: columnId.exactOptional(),
  removed: columnId.exactOptional(),
  base: z
    .union([
      z.strictObject({ value: z.number().positive() }),
      z.strictObject({ column: columnId }),
      z.strictObject({ reading: z.literal('first') }),
    ])
    .exactOptional(),
  guarantee: z
    .strictObject({
      limit: z.union([
        z.strictObject({ share: z.number().min(0) }),
        z.strictObject({ amount: z.number().min(0) }),
        z.strictObject({ column: columnId }),
      ]),
      uncounted: columnId.exactOptional(),
    })
    .exactOptional(),
  columns: z
    .array(z.strictObject({ output: z.enum(BOIL_OFF_OUTPUTS), name: nonEmpty }))
    .min(1)
    .refine((cs) => duplicates(cs.map((c) => c.output)).length === 0, 'Each value can be calculated only once.'),
});

/** What a source of emissions says besides its place and what it is. */
const emissionSourceParts = {
  from: z.union([
    z.strictObject({ column: columnId }),
    z.strictObject({ value: z.number().finite().min(0), unit: nonEmpty }),
  ]),
  data: z.enum(['primary', 'secondary']),
  blank: z.literal('none').exactOptional(),
  note: nonEmpty
    .refine((t) => [...t].length <= MAX_EMISSION_NOTE, `A note is at most ${MAX_EMISSION_NOTE} characters.`)
    .exactOptional(),
};
const shrinkageFactor = z
  .union([z.strictObject({ value: z.number().finite().min(1) }), z.strictObject({ column: columnId })])
  .exactOptional();
const warmingPotential = z.number().finite().positive();

const cargoEmissionsStep = z.strictObject({
  kind: z.literal('cargo_emissions'),
  delivered: z.strictObject({ energy: columnId, mass: columnId.exactOptional() }),
  loaded: columnId.exactOptional(),
  sources: z
    .array(
      z.union([
        z.strictObject({
          place: z.enum(['ballast', 'laden', 'voyage']),
          fuel: z.enum(MARINE_FUELS),
          slip: z.number().min(0).max(100).exactOptional(),
          co2: z.number().positive().max(MOST_CO2_PER_FUEL).exactOptional(),
          ...emissionSourceParts,
        }),
        z.strictObject({
          place: z.enum(EMISSION_PLACES),
          gas: z.enum(EMISSION_GASES),
          per: z.enum(['leaving', 'delivered']).exactOptional(),
          ...emissionSourceParts,
        }),
      ]),
    )
    .min(1)
    .max(MAX_EMISSION_SOURCES),
  shrinkage: z.strictObject({ transmission: shrinkageFactor, liquefaction: shrinkageFactor }).exactOptional(),
  factors: z.enum(EMISSION_TABLES).exactOptional(),
  potentials: z
    .union([
      z.strictObject({ set: z.enum(WARMING_POTENTIAL_SETS) }),
      z.strictObject({ ch4: warmingPotential, n2o: warmingPotential }),
    ])
    .exactOptional(),
  columns: z
    .array(z.strictObject({ output: z.enum(EMISSION_OUTPUTS), name: nonEmpty }))
    .min(1)
    .refine((cs) => duplicates(cs.map((c) => c.output)).length === 0, 'Each value can be calculated only once.'),
});

const resampleStep = z.strictObject({
  kind: z.literal('resample'),
  time: columnId,
  interval: z.enum(RESAMPLE_INTERVALS),
  zone: nonEmpty.exactOptional(),
  dayStart: z.int().min(0).max(23).exactOptional(),
  by: z.array(columnId),
  aggregations: z.array(z.strictObject({ column: columnId, method: z.enum(AGGREGATION_METHODS) })).min(1),
  interpolation: z.enum(['step', 'linear']).exactOptional(),
  gaps: z.enum(['mark', 'omit']),
});

const stepInput = z.discriminatedUnion('kind', [
  convertUnitStep,
  transformCrsStep,
  calculateStep,
  joinStep,
  localTimeStep,
  gasPropertiesStep,
  lngEnergyStep,
  boilOffStep,
  cargoEmissionsStep,
  filterStep,
  selectColumnsStep,
  resampleStep,
]);

const stepIdentity = { id: stepId, seq: auditSeq };
const step = z.discriminatedUnion('kind', [
  convertUnitStep.extend(stepIdentity),
  transformCrsStep.extend(stepIdentity),
  calculateStep.extend(stepIdentity),
  joinStep.extend(stepIdentity),
  localTimeStep.extend(stepIdentity),
  gasPropertiesStep.extend(stepIdentity),
  lngEnergyStep.extend(stepIdentity),
  boilOffStep.extend(stepIdentity),
  cargoEmissionsStep.extend(stepIdentity),
  filterStep.extend(stepIdentity),
  selectColumnsStep.extend(stepIdentity),
  resampleStep.extend(stepIdentity),
]);

// ---------------------------------------------------------------------------------------------
// Decisions

const rowList = z.array(rowId).min(1);
const cellInput = z.union([z.strictObject({ text: z.string() }), z.strictObject({ value: cellValue })]);

const decision = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('edit_cell'),
    datasetId,
    rowId,
    columnId,
    value: cellInput,
    reason: z.string(),
    issueId: issueId.exactOptional(),
  }),
  z.strictObject({
    kind: z.literal('accept_issue'),
    issueId,
    rows: z.union([z.literal('all'), rowList]),
    reason: z.string(),
  }),
  z.strictObject({
    kind: z.literal('exclude_rows'),
    datasetId,
    rows: z.union([rowList, z.strictObject({ issueId })]),
    reason: z.string(),
  }),
  z.strictObject({ kind: z.literal('comment_issue'), issueId, text: z.string() }),
  z.strictObject({ kind: z.literal('assign_issue'), issueId, assignee: z.string().nullable(), reason: z.string() }),
  z.strictObject({ kind: z.literal('sign_off'), datasetId, status: z.enum(SIGN_OFF_STATUSES), reason: z.string() }),
  z.strictObject({
    kind: z.literal('override_detection'),
    datasetId,
    columnId: columnId.exactOptional(),
    property: z.enum(OVERRIDABLE_PROPERTIES),
    value: json,
    reason: z.string(),
  }),
  z.strictObject({ kind: z.literal('set_project_area'), bbox: bbox.nullable(), reason: z.string() }),
  z.strictObject({ kind: z.literal('set_conventions'), conventions, reason: z.string() }),
  z.strictObject({
    kind: z.literal('set_contract'),
    name: z.string(),
    conventions: conventions.nullable(),
    reason: z.string(),
  }),
  z.strictObject({
    kind: z.literal('assign_contract'),
    datasetId,
    contract: z.string().nullable(),
    reason: z.string(),
  }),
  z.strictObject({
    kind: z.literal('place_dataset'),
    datasetId,
    site: z.string().nullable(),
    asset: z.string().nullable(),
    reason: z.string(),
  }),
  z.strictObject({
    kind: z.literal('set_technology'),
    id: z.string(),
    technology: methaneTechnology.nullable(),
    reason: z.string(),
  }),
  z.strictObject({
    kind: z.literal('set_methane_role'),
    datasetId,
    role: methaneRole.nullable(),
    reason: z.string(),
  }),
  z.strictObject({ kind: z.literal('set_reconciliation'), settings: reconciliationSettings, reason: z.string() }),
  z.strictObject({
    kind: z.literal('set_investigation'),
    site: z.string(),
    investigation: investigation.nullable(),
    reason: z.string(),
  }),
  z.strictObject({ kind: z.literal('set_attribution'), settings: attributionSettings, reason: z.string() }),
  z.strictObject({ kind: z.literal('update_rule_packs'), reason: z.string() }),
  z.strictObject({ kind: z.literal('revert'), seq: auditSeq, reason: z.string() }),
]);

// ---------------------------------------------------------------------------------------------
// Manifests

const rulePackRef = z.strictObject({ id: nonEmpty, version: semver, sha256 });
/** Two versions of one pack may both be recorded (older check runs used the older one); one version twice may not. */
const packKey = (ref: { id: string; version: string }): string => `${ref.id}@${ref.version}`;
const registryRef = z.strictObject({ version: nonEmpty, sha256 });
const auditHead = z.strictObject({ seq: auditSeq, hash: sha256 });
const signOff = z.strictObject({
  seq: auditSeq,
  at: isoUtc,
  by: z.strictObject({ profileId: nonEmpty, name: nonEmpty, role: z.enum(ROLES) }),
  status: z.enum(SIGN_OFF_STATUSES),
  statement: z.string(),
  changedSeq: auditSeq.nullable(),
});
const originalFileShape = { fileId: sha256, name: nonEmpty, size: count, mediaType: nonEmpty, addedSeq: auditSeq };

const projectManifest = z
  .strictObject({
    format: z.literal('tracewell-project'),
    formatVersion: z.enum(['0.1', '0.2']),
    appVersion: nonEmpty,
    projectId,
    name: nonEmpty,
    createdAt: isoUtc,
    savedAt: isoUtc,
    savedBy: nonEmpty,
    unitSystem: z.enum(['SI', 'Oilfield']),
    projectArea: bbox.nullable(),
    unitRegistry: registryRef,
    rulePacks: z.array(rulePackRef),
    originals: z.array(z.strictObject({ ...originalFileShape, path: packagePath })),
    datasets: z.array(
      z.strictObject({ id: datasetId, name: nonEmpty, rowCount: count, workingDigest: sha256, outputDigest: sha256 }),
    ),
    auditHead,
    entries: z.array(z.strictObject({ path: packagePath, size: count, sha256 })),
    caches: z
      .array(
        z.strictObject({
          datasetId,
          sourceSeq: auditSeq,
          afterSeq: auditSeq.exactOptional(),
          kind: z.enum(['rows', 'exceptions', 'notes', 'issues']),
          path: packagePath,
        }),
      )
      .exactOptional(),
  })
  .superRefine((m, ctx) => {
    if (m.caches !== undefined && m.formatVersion !== '0.2') {
      ctx.addIssue({ code: 'custom', path: ['caches'], message: 'Caches need format version 0.2.' });
    }
    const listed = new Set(m.entries.map((e) => e.path));
    m.caches?.forEach((c, i) => {
      if (!listed.has(c.path)) {
        ctx.addIssue({ code: 'custom', path: ['caches', i, 'path'], message: `The cache ${c.path} is not an entry.` });
      }
      if ((c.kind === 'issues') !== (c.afterSeq !== undefined)) {
        ctx.addIssue({
          code: 'custom',
          path: ['caches', i, 'afterSeq'],
          message: 'An issues cache names the entry it follows, and only an issues cache does.',
        });
      }
    });
    requireUnique<{ id: string; version: string }>('rulePacks', packKey)(m.rulePacks, ctx);
    requireUnique<{ fileId: string }>('originals', (o) => o.fileId)(m.originals, ctx);
    requireUnique<{ id: string }>('datasets', (d) => d.id)(m.datasets, ctx);
    requireUnique<{ path: string }>('entries', (e) => e.path)(m.entries, ctx);
  });

const assumption = z.strictObject({
  datasetId,
  columnId: columnId.nullable(),
  property: nonEmpty,
  value: json,
  confidence: z.enum(CONFIDENCES),
  evidence: z.string(),
});

const substitution = z.strictObject({
  ruleId: z.literal('TW-EXP-002'),
  what: nonEmpty,
  why: nonEmpty,
  instead: nonEmpty,
});

const validationReport = z
  .strictObject({
    ok: z.boolean(),
    checks: z.array(
      z.strictObject({
        id: z.enum(VALIDATION_CHECK_IDS),
        ok: z.boolean(),
        detail: z.string(),
        file: z.string().exactOptional(),
      }),
    ),
  })
  .refine((r) => !r.ok || r.checks.every((c) => c.ok), {
    message: 'A validation report cannot be ok while one of its checks failed.',
    path: ['ok'],
  })
  // An export is reported as validated only after it was read back, so "ok" with nothing checked is a hidden failure.
  .refine((r) => !r.ok || r.checks.length > 0, {
    message: 'A validation report cannot be ok without any check.',
    path: ['ok'],
  });

const exportColumn = z.strictObject({
  id: columnId,
  name: z.string(),
  header: z.string(),
  type: z.enum(LOGICAL_TYPES),
  unit: z.string().nullable(),
  sha256,
});

/** What a daily or monthly report covers, as its export's manifest records it (SAD decision D-52). */
const exportedReport = z.strictObject({
  settings: z
    .strictObject({
      period: z.enum(['day', 'month']),
      of: z.string(),
      date: columnId,
      series: z.array(columnId),
      values: z.array(z.strictObject({ column: columnId, as: z.enum(REPORT_BASES) })).min(1),
    })
    .refine((x) => isDateText(x.period === 'day' ? x.of : `${x.of}-01`), {
      message: 'Expected the day as YYYY-MM-DD, or the month as YYYY-MM.',
      path: ['of'],
    }),
  from: calendarDate,
  to: calendarDate,
  series: count,
  rows: count,
  undated: count,
  notes: count,
});

/** Figures a statement gives of a cargo, none below zero. */
const atLeastZero = z.number().min(0);
const stagedFigures = {
  co2e: atLeastZero,
  intensity: atLeastZero,
  ch4: atLeastZero.nullable(),
  secondary: atLeastZero.nullable(),
};

/** What emissions statements state of each cargo, as their export's manifest records it (SAD decision D-57). */
const exportedStatements = z.strictObject({
  settings: z.strictObject({
    step: stepId,
    reporter: nonEmpty,
    cargo: columnId,
    details: z.partialRecord(z.enum(CARGO_DETAILS), columnId),
    rows: z.array(rowId).nullable(),
  }),
  factors: registryRef,
  cargoes: z
    .array(
      z.strictObject({
        file: packagePath,
        row: rowId,
        cargo: nonEmpty,
        figures: z.strictObject({
          energy: positive,
          mass: positive.nullable(),
          loaded: positive.nullable(),
          gained: z.boolean(),
          shrinkage: z.strictObject({ transmission: positive.nullable(), liquefaction: positive.nullable() }),
          ...stagedFigures,
          ch4Intensity: atLeastZero.nullable(),
          ch4Share: atLeastZero.nullable(),
          stages: z.array(z.strictObject({ stage: z.enum(EMISSION_STAGES), ...stagedFigures })).min(1),
          sources: z
            .array(
              z.strictObject({
                amount: atLeastZero,
                energy: positive.nullable(),
                co2: atLeastZero.nullable(),
                ch4: atLeastZero.nullable(),
                n2o: atLeastZero.nullable(),
                co2e: atLeastZero.nullable(),
                blank: z.boolean(),
              }),
            )
            .min(1),
        }),
      }),
    )
    .min(1),
});

const exportManifest = z
  .strictObject({
    format: z.literal('tracewell-export'),
    formatVersion: z.literal('0.1'),
    exportId,
    createdAt: isoUtc,
    appVersion: nonEmpty,
    owner: nonEmpty,
    profile: z.enum(EXPORT_PROFILE_IDS),
    project: z.strictObject({ id: projectId, name: nonEmpty }),
    dataset: z.strictObject({
      id: datasetId,
      name: nonEmpty,
      rowCount: count,
      partial: z.boolean(),
      columns: z.array(exportColumn),
      viewDigest: sha256,
    }),
    sources: z.array(z.strictObject(originalFileShape)),
    rulePacks: z.array(rulePackRef),
    unitRegistry: registryRef,
    steps: z.array(step),
    excludedRows: count,
    openIssues: z.strictObject({ error: count, warning: count, note: count }),
    assumptions: z.array(assumption),
    substitutions: z.array(substitution),
    options: z.strictObject({ neutralizeFormulas: z.boolean() }).exactOptional(),
    report: exportedReport.exactOptional(),
    statement: exportedStatements.exactOptional(),
    conventions: conventions.exactOptional(),
    signOff: signOff.exactOptional(),
    files: z.array(z.strictObject({ path: packagePath, size: count, sha256, role: z.enum(EXPORT_FILE_ROLES) })),
    validation: validationReport,
    auditHead,
  })
  .superRefine((m, ctx) => {
    requireUnique<{ id: string; version: string }>('rulePacks', packKey)(m.rulePacks, ctx);
    requireUnique<{ fileId: string }>('sources', (o) => o.fileId)(m.sources, ctx);
    requireUnique<{ id: string }>('steps', (st) => st.id)(m.steps, ctx);
    requireUnique<{ path: string }>('files', (f) => f.path)(m.files, ctx);
    requireUnique<{ id: string }>('columns', (c) => c.id)(m.dataset.columns, ctx);
  });

/** The manifest of an output of the methane reconciliation (FR-MET-12, SAD decision D-40). */
const methaneExportManifest = z
  .strictObject({
    format: z.literal('tracewell-methane-export'),
    formatVersion: z.literal('0.1'),
    exportId,
    createdAt: isoUtc,
    appVersion: nonEmpty,
    owner: nonEmpty,
    output: z.enum(METHANE_OUTPUT_IDS),
    project: z.strictObject({ id: projectId, name: nonEmpty }),
    reconciliation: z.strictObject({
      settings: reconciliationSettings,
      periodHours: count,
      draws: count,
      sites: count,
      compared: count,
      investigations: count,
      sha256,
    }),
    datasets: z.array(
      z.strictObject({
        id: datasetId,
        name: nonEmpty,
        kind: z.enum(METHANE_ROLE_KINDS as [MethaneRoleKind, ...MethaneRoleKind[]]),
        technology: nonEmpty.nullable(),
        runSignal: z
          .strictObject({ column: nonEmpty, time: nonEmpty, equipment: nonEmpty.nullable(), condition: runCondition })
          .exactOptional(),
        use: z.enum(RECONCILIATION_USES),
        rows: count,
        counted: count,
        source: z.strictObject(originalFileShape).nullable(),
      }),
    ),
    technologies: z.strictObject({ library: registryRef, count, sha256 }),
    rulePacks: z.array(rulePackRef),
    openWarnings: z.strictObject({ findings: count, datasets: count, sites: count }),
    files: z.array(z.strictObject({ path: packagePath, size: count, sha256, role: z.enum(METHANE_FILE_ROLES) })),
    validation: validationReport,
    auditHead,
  })
  .superRefine((m, ctx) => {
    requireUnique<{ id: string; version: string }>('rulePacks', packKey)(m.rulePacks, ctx);
    requireUnique<{ id: string }>('datasets', (d) => d.id)(m.datasets, ctx);
    requireUnique<{ path: string }>('files', (f) => f.path)(m.files, ctx);
  });

// ---------------------------------------------------------------------------------------------
// Unit registry

const unitDef = z.strictObject({
  // A derived column is named '<column>~<code>', so a code cannot hold whitespace or '~'.
  code: z.string().regex(/^[^\s~]+$/, "Expected a unit code without whitespace or '~'."),
  label: nonEmpty,
  aliases: z.array(nonEmpty),
  quantity: z.enum(QUANTITY_KINDS),
  toSI: z.strictObject({ factor: positive, offset: z.number() }),
  exact: z.boolean(),
  convention: z.enum(UNIT_CONVENTIONS).nullable(),
  source: nonEmpty,
});

/** Every code and alias must name one unit only; a unit may repeat its own code among its aliases. */
function unitNamesUnique(units: readonly UnitDef[], ctx: z.RefinementCtx): void {
  const names = units.flatMap((u) => [...new Set([u.code, ...u.aliases])]);
  for (const name of duplicates(names)) {
    ctx.addIssue({
      code: 'custom',
      path: ['units'],
      message: `The unit name "${name}" is used by more than one unit.`,
    });
  }
}

const unitRegistry = z
  .strictObject({ version: nonEmpty, units: z.array(unitDef).min(1) })
  .superRefine((r, ctx) => unitNamesUnique(r.units, ctx));

// ---------------------------------------------------------------------------------------------
// Mapping templates (FR-IMP-06)

const templateColumn = z.strictObject({
  sourceHeader: z.array(z.string()).min(1),
  name: nonEmpty,
  type: z.enum(LOGICAL_TYPES),
  unit: nonEmpty.nullable(),
  role: z.enum(COLUMN_ROLES),
  nullMarkers: z.array(z.string()),
  dateFormat: z.enum(DATE_FORMATS).exactOptional(),
  timezone: z.enum(TIMEZONE_MODES).exactOptional(),
});

const mappingTemplate = z.strictObject({
  id: z.string().regex(/^mt_[0-9a-f]{12}$/, "Expected a template ID: 'mt_' and 12 lowercase hex characters."),
  name: nonEmpty,
  savedFrom: z.strictObject({ fileName: nonEmpty, format: z.enum(SOURCE_FORMATS) }),
  columns: z.array(templateColumn).min(1),
  savedAt: isoUtc,
  savedBy: nonEmpty,
});

// ---------------------------------------------------------------------------------------------
// Recipes (FR-RCP-01..03): read from files other people send, so every part is checked

const recipeColumn = z.strictObject({
  key: columnId,
  name: nonEmpty,
  type: z.enum(LOGICAL_TYPES),
  unit: nonEmpty.nullable(),
});

const recipeBaselineIssue = z.strictObject({
  ruleId: nonEmpty,
  columns: z.array(nonEmpty),
  severity: z.enum(SEVERITIES),
  flagged: count,
});

const recipe = z.strictObject({
  format: z.literal('tracewell-recipe'),
  formatVersion: z.literal(1),
  id: z.string().regex(/^rcp_[0-9a-f]{12}$/, "Expected a recipe ID: 'rcp_' and 12 lowercase hex characters."),
  name: nonEmpty,
  version: z.int().min(1),
  savedAt: isoUtc,
  savedBy: nonEmpty,
  appVersion: semver,
  columns: z.array(recipeColumn),
  check: z.strictObject({ packs: z.array(rulePackRef).min(1) }).nullable(),
  steps: z.array(stepInput),
  export: z.strictObject({ profile: z.enum(EXPORT_PROFILE_IDS), neutralizeFormulas: z.boolean() }).nullable(),
  baseline: z.strictObject({ rows: count, issues: z.array(recipeBaselineIssue) }).nullable(),
});

// ---------------------------------------------------------------------------------------------
// The register of calculation methods (FR-PRC-05): both engines read it and their tests run its
// cases, so a case with a missing part is refused here rather than skipped there

const methodText = z.string().refine((s) => s.trim() !== '', 'Expected text that is not blank.');
const methodTolerance = z.union([z.number().min(0), z.record(nonEmpty, z.number().min(0))]);

const functionCase = z.strictObject({
  title: methodText,
  source: methodText,
  kind: z.literal('function'),
  function: z.enum(METHOD_FUNCTIONS),
  input: z.record(z.string(), json),
  expect: z.record(nonEmpty, z.union([z.number(), z.array(z.number()).min(1)])),
  tolerance: methodTolerance,
});

/** A figure of a report that a case checks: null where the report has none, left out where it is not checked. */
const checkedFigure = z.number().nullable().exactOptional();

const datasetExpectation = z.union([
  z.strictObject({ column: methodText, unit: nonEmpty.nullable().exactOptional(), values: z.array(cellValue) }),
  z.strictObject({ rule: nonEmpty, column: methodText.exactOptional(), rows: z.array(z.int().min(1)) }),
  z.strictObject({
    report: z.strictObject({
      period: z.enum(['day', 'month']),
      of: nonEmpty.nullable(),
      date: methodText,
      series: z.array(methodText),
      values: z.array(z.strictObject({ column: methodText, as: z.enum(REPORT_BASES) })).min(1),
    }),
    figures: z
      .array(
        z.strictObject({
          value: methodText,
          series: z.array(cellValue).nullable(),
          day: checkedFigure,
          before: checkedFigure,
          change: checkedFigure,
          amount: z
            .strictObject({
              day: z.number().nullable(),
              before: z.number().nullable(),
              change: z.number().nullable(),
            })
            .nullable()
            .exactOptional(),
          total: checkedFigure,
          mean: checkedFigure,
        }),
      )
      .min(1),
  }),
]);

const datasetCaseParts = {
  title: methodText,
  source: methodText,
  kind: z.literal('dataset'),
  csv: z.array(z.string()).min(2),
  steps: z.array(z.record(z.string(), json)),
};

const datasetCase = z.union([
  z.strictObject({ ...datasetCaseParts, expect: z.array(datasetExpectation).min(1), tolerance: methodTolerance }),
  z.strictObject({ ...datasetCaseParts, refusal: z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'Expected an error code.') }),
]);

const calculationMethod = z.strictObject({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Expected a method ID: lowercase words joined by hyphens.'),
  name: methodText,
  category: z.enum(METHOD_CATEGORIES),
  requirements: z
    .array(z.string().regex(/^[A-Z]+-[A-Z]+-\d{2}$/, "Expected a requirement such as 'FR-PRC-05'."))
    .min(1),
  description: methodText,
  formula: methodText,
  sources: z.array(methodText).min(1),
  applicability: methodText,
  usedBy: z.array(methodText).min(1),
  cases: z.array(z.union([functionCase, datasetCase])).min(1),
});

const methodRegister = z.strictObject({
  format: z.literal('tracewell-methods'),
  version: z.string().regex(/^\d{4}\.\d+$/, "Expected a register version such as '2026.1'."),
  basis: methodText,
  methods: z.array(calculationMethod).min(1),
});

// ---------------------------------------------------------------------------------------------
// The time-zone registry (decision D-43)

const zoneName = z
  .string()
  .regex(/^[A-Z][A-Za-z]+(?:\/[A-Za-z0-9_+-]+){1,2}$/, "Expected a zone name such as 'Europe/London'.");
const zoneInstant = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, "Expected an instant such as '1970-01-01T00:00:00Z'.");
const countryCode = z.string().regex(/^[A-Z]{2}$/, 'Expected an ISO 3166 country code: two capital letters.');
/** No clocks have been more than 14 hours from UTC since 1970; 18 hours bounds any offset. */
const zoneOffset = z.tuple([
  z
    .int()
    .min(-18 * 3600)
    .max(18 * 3600),
  z.boolean(),
  z.string().regex(/^(?:[A-Za-z]{2,6}|[+-]\d{2}(?:\d{2})?)$/, "Expected an abbreviation such as 'BST' or '+0530'."),
]);
const zoneDef = z.strictObject({
  id: zoneName,
  countries: z.array(countryCode).min(1),
  comment: z.string(),
  offsets: z.array(zoneOffset).min(1),
  initial: z.int().min(0),
  changes: z.array(z.tuple([z.int(), z.int().min(0)])),
});

/**
 * What the readers rely on: each offset index names an offset, every offset is kept at some time,
 * each change changes the offset kept, the changes are in order within the registry's years, and
 * two changes are further apart than their jumps together, so a local time is at most two instants.
 */
function zoneProblems(zone: ZoneDef, from: number, to: number): string[] {
  const n = zone.offsets.length;
  const at = (k: number): number => (zone.offsets[k] as ZoneOffset)[0];
  if (zone.initial >= n) return [`${zone.id} starts with offset ${zone.initial}, which it does not list.`];
  const problems: string[] = [];
  const keys = zone.offsets.map((o) => o.join(' '));
  if (duplicates(keys).length > 0) problems.push(`${zone.id} lists an offset twice.`);
  const used = new Set([zone.initial]);
  let kept = zone.initial;
  let previous = { t: from, jump: 0 };
  for (const [t, k] of zone.changes) {
    if (k >= n) return [...problems, `${zone.id} changes at ${t} to offset ${k}, which it does not list.`];
    if (k === kept) problems.push(`${zone.id} changes at ${t} to the offset it already keeps.`);
    if (t <= previous.t || t >= to) problems.push(`${zone.id} changes at ${t}, out of order or outside the registry.`);
    const jump = Math.abs(at(k) - at(kept));
    if (previous.t > from && t > previous.t && t - previous.t <= previous.jump + jump) {
      problems.push(
        `${zone.id} changes twice within ${t - previous.t} s, so a local time between could be three instants.`,
      );
    }
    used.add(k);
    kept = k;
    previous = { t, jump };
  }
  if (used.size < n) problems.push(`${zone.id} lists an offset it never keeps.`);
  return problems;
}

const zoneRegistry = z
  .strictObject({
    format: z.literal('tracewell-zones'),
    version: z.string().regex(/^\d{4}[a-z]$/, "Expected a release of the database such as '2026e'."),
    source: nonEmpty,
    from: zoneInstant,
    to: zoneInstant,
    countries: z.array(z.tuple([countryCode, nonEmpty])).min(1),
    zones: z.array(zoneDef).min(1),
    links: z.array(z.tuple([zoneName, zoneName])),
  })
  .superRefine((r, ctx) => {
    const issue = (path: (string | number)[], message: string): void => ctx.addIssue({ code: 'custom', path, message });
    const from = Date.parse(r.from) / 1000;
    const to = Date.parse(r.to) / 1000;
    if (!(from < to)) issue(['to'], 'The registry must end after it starts.');
    for (const code of duplicates(r.countries.map((c) => c[0]))) issue(['countries'], `${code} is listed twice.`);
    const countries = new Set(r.countries.map((c) => c[0]));
    const ids = r.zones.map((z) => z.id);
    for (const id of duplicates(ids)) issue(['zones'], `${id} is listed twice.`);
    r.zones.forEach((zone, i) => {
      for (const code of zone.countries) {
        if (!countries.has(code)) issue(['zones', i, 'countries'], `${zone.id} names ${code}, which is not listed.`);
      }
      for (const problem of zoneProblems(zone, from, to)) issue(['zones', i], problem);
    });
    const zones = new Set(ids);
    for (const name of duplicates(r.links.map((l) => l[0]))) issue(['links'], `${name} is listed twice.`);
    r.links.forEach(([name, zone], i) => {
      if (zones.has(name)) issue(['links', i], `${name} is a zone, so it cannot also lead to one.`);
      if (!zones.has(zone)) issue(['links', i], `${name} leads to ${zone}, which is not a zone.`);
    });
  });

// ---------------------------------------------------------------------------------------------
// Compile-time proof that each schema accepts exactly the shape of its model type

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Proof<T extends true> = T;
type _SchemaProofs = [
  Proof<Same<z.output<typeof auditEntry>, AuditEntry>>,
  Proof<Same<z.output<typeof rulePack>, RulePack>>,
  Proof<Same<z.output<typeof checkSpec>, CheckSpec>>,
  Proof<Same<z.output<typeof stepInput>, StepInput>>,
  Proof<Same<z.output<typeof decision>, Decision>>,
  Proof<Same<z.output<typeof projectManifest>, ProjectManifest>>,
  Proof<Same<z.output<typeof exportManifest>, ExportManifest>>,
  Proof<Same<z.output<typeof methaneExportManifest>, MethaneExportManifest>>,
  Proof<Same<z.output<typeof unitRegistry>, { version: string; units: UnitDef[] }>>,
  Proof<Same<z.output<typeof mappingTemplate>, MappingTemplate>>,
  Proof<Same<z.output<typeof recipe>, Recipe>>,
  Proof<Same<z.output<typeof methodRegister>, MethodRegisterFile>>,
  Proof<Same<z.output<typeof zoneRegistry>, ZoneRegistryFile>>,
];

/**
 * Measures the whole document before any recursive part of a schema walks it. Without this, input
 * nested a few thousand levels deep (which JSON.parse accepts) makes safeParse throw a RangeError
 * instead of returning a failure, and a tampered project file could not even be opened read-only.
 */
function bounded<T>(schema: z.ZodType<T>): z.ZodType<T> {
  return z
    .custom<unknown>(
      (v) => withinDepth(v),
      `Expected a document whose arrays and objects nest at most ${MAX_JSON_DEPTH} levels deep.`,
    )
    .pipe(schema);
}

export const schemas: {
  auditEntry: z.ZodType<AuditEntry>;
  rulePack: z.ZodType<RulePack>;
  stepInput: z.ZodType<StepInput>;
  decision: z.ZodType<Decision>;
  projectManifest: z.ZodType<ProjectManifest>;
  exportManifest: z.ZodType<ExportManifest>;
  methaneExportManifest: z.ZodType<MethaneExportManifest>;
  unitRegistry: z.ZodType<{ version: string; units: UnitDef[] }>;
  mappingTemplate: z.ZodType<MappingTemplate>;
  recipe: z.ZodType<Recipe>;
  methodRegister: z.ZodType<MethodRegisterFile>;
  zoneRegistry: z.ZodType<ZoneRegistryFile>;
} = Object.freeze({
  auditEntry: bounded(auditEntry),
  rulePack: bounded(rulePack),
  stepInput: bounded(stepInput),
  decision: bounded(decision),
  projectManifest: bounded(projectManifest),
  exportManifest: bounded(exportManifest),
  methaneExportManifest: bounded(methaneExportManifest),
  unitRegistry: bounded(unitRegistry),
  mappingTemplate: bounded(mappingTemplate),
  recipe: bounded(recipe),
  methodRegister: bounded(methodRegister),
  zoneRegistry: bounded(zoneRegistry),
});
