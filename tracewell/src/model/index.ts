// Public entry point of the model module, imported elsewhere as '@tw/model': the shared vocabulary
// of types, canonical encodings, schemas, errors and constants. Files that hold only public types
// are re-exported whole; the others list their public names so internal helpers stay private.

export type * from './ids';
export type * from './schema';
export type * from './formats';
export type * from './units';
export type * from './conventions';
export type * from './gas';
export type * from './lng';
export type * from './boil-off';
export type * from './emissions';
export type * from './rules';
export type * from './issues';
export type * from './audit';
export type * from './decisions';
export type * from './steps';
export type * from './export';
export type * from './project';
export type * from './dto';
export type * from './templates';
export type * from './recipes';
export type * from './compare';
export type * from './report';
export type * from './statement';
export type * from './methane';
export type * from './reconciliation';
export type * from './attribution';
export { MAX_COMPARED_GROUPS, MAX_COMPARE_ROWS, MAX_DIFFERENCES, ROW_COUNT_COLUMN } from './compare';
export { MAX_SPLIT_FACTORS, isProduct } from './products';
export { MAX_REPORT_LISTED, MAX_REPORT_NOTES, MAX_REPORT_SERIES, MAX_REPORT_VALUES } from './report';
export { CARGO_DETAILS, MAX_STATEMENTS, MAX_STATEMENT_REPORTER, listedStages } from './statement';
export { COVERAGE_KINDS, isCoverageKind } from './rules';
export { GAS_PROPERTIES, GAS_SHARE_UNITS, MAX_GAS_TOLERANCE, gasPropertyUnit, statedBasis } from './gas';
export { LNG_ENERGY_UNITS, LNG_OUTPUTS, LNG_TRANSFERS, LNG_VAPOUR_GASES, lngCalculates, lngOutputUnit } from './lng';
export { BOIL_OFF_OUTPUTS, boilOffCalculates, boilOffOutputUnit } from './boil-off';
export {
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
  emissionCalculates,
  emissionGives,
  emissionOutputUnit,
  emissionStage,
  emissionsStateMethane,
} from './emissions';
export { MAX_CALCULATION_OPS, MAX_JOIN_ROWS, MAX_RESAMPLE_ROWS } from './steps';
export type { Operation, SignOff, SignOffStatus } from './review';
export {
  ASSIGNEE_MAX_LENGTH,
  OPERATIONS,
  ROLES,
  SIGN_OFF_STATUSES,
  checkedProfile,
  roleRefusal,
  signOffText,
  signOffsOf,
} from './review';

export type {
  CellValue,
  DateCell,
  DateTimeCell,
  Geometry,
  GeometryCell,
  LogicalType,
  Position,
  RawField,
} from './values';
export {
  isBelowDetectionLimit,
  isDateCell,
  isDateText,
  isDateTimeCell,
  isDateTimeText,
  isGeometryCell,
  rawToText,
  typeWord,
} from './values';

export { canonicalCell, canonicalJson, canonicalNumber, earlierCell, earlierJson, utf8 } from './canonical';

export type { Assumption, Confidence, Detection } from './detection';
export { detection, userDetection } from './detection';

export { MAX_PLACE_NAME } from './project';
export type { JobKind } from './jobs';
export { PAUSABLE_JOBS, isPausable, jobPausedError, notPausableError } from './jobs';
export type { EngineErrorData, EngineText, EngineTextValue, ErrorCode, Msg } from './errors';
export {
  EngineError,
  chainTexts,
  isEngineText,
  joinTexts,
  locatorFields,
  messageOf,
  phaseFields,
  textOf,
  tx,
  verbatim,
} from './errors';
export {
  COMBUSTION_TEMPERATURES,
  ENERGY_UNITS,
  MAX_CONTRACT_NAME,
  METERING_TEMPERATURES,
  NO_CONVENTIONS,
  STANDARD_CONDITIONS,
  TONNE_ENERGY_UNITS,
  conventionsAgree,
  conventionsProblem,
  conventionsText,
  effectiveConventions,
  referenceTemperatureText,
  standardConditionsText,
} from './conventions';

export {
  HIERARCHY_CONFLICT_KINDS,
  MAX_CONFLICT_ROWS,
  MAX_DETECTION_THRESHOLD,
  MAX_HIERARCHY_CONFLICTS,
  MAX_HIERARCHY_NAMES,
  MAX_QUANTIFICATION_UNCERTAINTY,
  MAX_TECHNOLOGIES,
  MAX_TECHNOLOGY_NAME,
  MAX_TECHNOLOGY_NOTE,
  MAX_TECHNOLOGY_REFERENCE,
  MAX_TECHNOLOGY_REFERENCES,
  SPATIAL_SCALES,
  TECHNOLOGY_ID,
  TECHNOLOGY_PLATFORMS,
  TEMPORAL_COVERAGES,
  MAX_RUN_STATES,
  MAX_STATE_LENGTH,
  METHANE_ROLE_COLUMNS,
  METHANE_ROLE_KINDS,
  RUN_THRESHOLDS,
  methaneRoleProblem,
  putTechnology,
  recordedRole,
  recordedTechnology,
  roleColumnIds,
  roleOfEntry,
  technologyProblem,
} from './methane';
export {
  MAX_DRAWS,
  MAX_RATE,
  MAX_ITERATIONS,
  MAX_RECONCILIATION_DAYS,
  MAX_RECONCILIATION_UNCERTAINTY,
  MAX_SEED,
  MIN_ITERATIONS,
  MAX_SITE_ITEMS,
  MAX_SITE_ROW_IDS,
  MAX_COVERAGE_FINDINGS,
  INVESTIGATION_CAUSES,
  MAX_EXPLANATION,
  MAX_INVESTIGATIONS,
  MAX_SITE_NAME,
  dayNumber,
  dayText,
  investigationProblem,
  investigationTriggers,
  periodHours,
  putInvestigation,
  reconciliationProblem,
  recordedInvestigation,
  recordedReconciliation,
} from './reconciliation';
export {
  MAX_ATTRIBUTED_ROWS,
  MAX_ATTRIBUTION_RADIUS,
  MAX_ROW_CANDIDATES,
  MAX_WIND_TOLERANCE,
  attributionProblem,
  recordedAttribution,
} from './attribution';
export type {
  CalculationMethod,
  DatasetCase,
  DatasetExpectation,
  FunctionCase,
  MethodCase,
  MethodCategory,
  MethodFunction,
  MethodRegister,
  MethodRegisterFile,
  MethodTolerance,
  ReportExpectation,
} from './methods';
export { METHOD_CATEGORIES, METHOD_FUNCTIONS } from './methods';
export type { TimeZoneInfo, TimeZoneList, ZoneDef, ZoneOffset, ZoneRegistryFile } from './zones';

export { schemas } from './schemas';

export {
  APP_NAME,
  AUDIT_GENESIS_PREFIX,
  BATCH_ROWS,
  EXCEL_MAX_CELL_CHARS,
  EXCEL_MAX_DATA_ROWS,
  MIN_REASON_LENGTH,
  PLACES_DEFAULT,
  DENSITY_LEVEL_MAX,
  PLACES_MAX,
  PREVIEW_MAX_BYTES,
  ROW_WINDOW_MAX,
  SERIES_BUCKETS_DEFAULT,
  SERIES_BUCKETS_MAX,
  SERIES_MAX,
  SHEET_ROW_STRIDE,
} from './constants';
