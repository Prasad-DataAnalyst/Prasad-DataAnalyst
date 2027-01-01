/**
 * The engine protocol (SAD section 4.1): the only engine dependency of the UI. Every method takes
 * and returns structured-clone-safe data, long operations are jobs, and data is read in windows,
 * so a native engine can implement the same interface behind another transport.
 */
import type {
  CompareRequest,
  DatasetHealth,
  AuditEntry,
  AuditQuery,
  CellLineage,
  CrsInfo,
  EmissionFactorList,
  GasComponentList,
  MethodRegister,
  TimeZoneList,
  ChainReport,
  ColumnId,
  ColumnStates,
  ColumnStats,
  DatasetId,
  Decision,
  EngineErrorData,
  ExportProfileId,
  ExportProfileStatus,
  ExportRequest,
  FileInput,
  FileTarget,
  FormatOptions,
  ImportPreview,
  ImportRequestOptions,
  IsoUtc,
  Issue,
  IssueId,
  IssueOccurrence,
  IssueQuery,
  JobHandle,
  JobId,
  JobOutcome,
  JobProgress,
  MappingTemplate,
  Page,
  PageRequest,
  ProjectSummary,
  RecipePlan,
  RecoveryInfo,
  ReportRequest,
  StatementRequest,
  QuantityKind,
  RowId,
  RowWindow,
  RowWindowRequest,
  RulePack,
  SavedRecipe,
  SourceFormat,
  StepId,
  StepInput,
  StepPreview,
  TableSchema,
  TemplateId,
  UnitInfo,
  UserProfile,
  PlacesRequest,
  PlacesWindow,
  DensityGrid,
  DensityRequest,
  SeriesRequest,
  SeriesWindow,
  MethaneHierarchy,
  MethaneExportRequest,
  ReconciliationSiteRows,
} from '@tw/model';

/** Semantic version of this protocol; a major mismatch between UI and engine is refused (SAD section 4.2). */
export const PROTOCOL_VERSION = '0.55.0';

/** What an engine is and can do; the UI adapts to the capabilities rather than assuming them. */
export interface EngineInfo {
  name: string;
  version: string;
  protocol: string;
  capabilities: {
    formats: SourceFormat[];
    exportProfiles: ExportProfileId[];
    memoryBudgetBytes: number;
    spillToDisk: boolean;
    crsTransform: boolean;
  };
}

/**
 * The engine's methods. Methods that return a JobHandle start a job; its result (named in the
 * comment) is fetched with jobOutcome once a `job.done` event arrives, or with EngineClient.awaitJob.
 * There is deliberately no method that updates or deletes audit entries (FR-AUD-02).
 */
export interface EngineApi {
  hello(): Promise<EngineInfo>;
  newProject(o: { name: string; profile: UserProfile; unitSystem?: 'SI' | 'Oilfield' }): Promise<ProjectSummary>;
  getProject(): Promise<ProjectSummary>;
  /** Who is working (FR-AUD-03): later entries are recorded as theirs, and their role says what they may do. Protocol 0.12. */
  setProfile(profile: UserProfile): Promise<void>;
  /** Result: ProjectOpenReport. */
  openProject(file: FileInput): Promise<JobHandle>;
  /** Result: SaveResult. */
  saveProject(target?: FileTarget): Promise<JobHandle>;
  /**
   * Reads at most PREVIEW_MAX_BYTES. With `options`, the preview reads the file with those settings
   * (a delimiter, encoding or header rows the user chose) instead of the detected ones. `template`
   * chooses the mapping template (protocol 0.4): its ID, null for none, or left out for the one
   * that fits the file.
   */
  sniff(file: FileInput, o?: { options?: FormatOptions; template?: TemplateId | null }): Promise<ImportPreview>;
  /** Result: DatasetSummary. */
  importFile(file: FileInput, o?: ImportRequestOptions): Promise<JobHandle>;
  getSchema(datasetId: DatasetId, stage?: 'working' | 'output'): Promise<TableSchema>;
  getRows(q: RowWindowRequest): Promise<RowWindow>;
  getColumnStats(datasetId: DatasetId, columnId: ColumnId): Promise<ColumnStats>;
  /**
   * The different values of a column of text, whole numbers or true and false, as the states a run
   * signal names, with the rows of each (SAD decision D-50). Protocol 0.48.
   */
  getColumnStates(datasetId: DatasetId, columnId: ColumnId): Promise<ColumnStates>;
  /** Where a stage's rows are, in WGS 84 longitude and latitude, for the map (FR-MAP-01). Protocol 0.8. */
  getPlaces(q: PlacesRequest): Promise<PlacesWindow>;
  /** How many placed rows fall in each cell of a Web Mercator grid, for the map's density view (FR-MAP-03). Protocol 0.9. */
  getDensity(q: DensityRequest): Promise<DensityGrid>;
  /**
   * The points a chart draws: number columns of a stage against a date, date-time or number column,
   * at most four per span of the x range for each column (FR-MAP-01, SAD decision D-31). Protocol 0.20.
   */
  getSeries(q: SeriesRequest): Promise<SeriesWindow>;
  explainCell(datasetId: DatasetId, rowId: RowId, columnId: ColumnId): Promise<CellLineage>;
  /** Result: CheckSummary. */
  runChecks(datasetId: DatasetId): Promise<JobHandle>;
  listIssues(q: IssueQuery): Promise<Page<Issue>>;
  listOccurrences(issueId: IssueId, p: PageRequest): Promise<Page<IssueOccurrence>>;
  /** The data health score of a dataset (FR-VAL-05). Protocol 0.3. */
  getHealth(datasetId: DatasetId): Promise<DatasetHealth>;
  /**
   * The project's sites, assets and sources, as its datasets with a methane role name them, and the
   * conflicts between them (FR-MET-02, SAD decision D-35). Protocol 0.26.
   */
  getMethaneHierarchy(): Promise<MethaneHierarchy>;
  /**
   * Reconciles the project's methane inventory with its measurements, as its reconciliation
   * settings say (FR-MET-04 to FR-MET-07, SAD decision D-36); nothing is recorded. Result:
   * Reconciliation. Protocol 0.29; each site's and the totals' figures after the investigations'
   * adjustments (FR-MET-09, SAD decision D-37) 0.31; measurements that name no site counted at the
   * site they are attributed to, when the project has attribution settings (FR-MET-03, SAD decision
   * D-38), 0.34; the sites' coverage against the coverage rules of the built-in OGMP pack and of the
   * installed packs (FR-MET-11, SAD decision D-39), 0.35.
   */
  reconcile(): Promise<JobHandle>;
  /**
   * The rows behind one site of the project's reconciliation, read from the rows as they are now by
   * the reconciliation's rules: the inventory's sources, the visits and their groups, detections,
   * operating hours and the rows left out, with their row IDs (FR-MET-08, SAD decision D-36); a
   * site no row names has none. Protocol 0.30; the rows attributed to the site 0.34; what its run
   * signals say 0.48.
   */
  getReconciliationSite(site: string): Promise<ReconciliationSiteRows>;
  /**
   * Attributes the project's measurements that name no site to the sites, assets and sources its
   * locations datasets place, by position and the direction the wind blew from, as its attribution
   * settings say (FR-MET-03, SAD decision D-38); nothing is recorded. Result: Attribution.
   * Protocol 0.33.
   */
  attribute(): Promise<JobHandle>;
  /**
   * The `set_technology` decision and `ProjectSummary.methane`, the methane technology library, are
   * protocol 0.25; the `set_methane_role` decision and `DatasetSummary.methaneRole` 0.26; a role's
   * rate, uncertainty, time and operating hours columns, and the operating data role, 0.27; the
   * `set_reconciliation` decision and `ProjectSummary.methane.reconciliation` 0.28; the
   * `set_investigation` decision and `ProjectSummary.methane.investigations` 0.31; a role's wind
   * direction column, the `set_attribution` decision and `ProjectSummary.methane.attribution` 0.32;
   * an operating data role's run signal, in place of hours, and roles that name columns steps make
   * 0.48.
   */
  decide(d: Decision): Promise<AuditEntry[]>;
  /**
   * Installs a signed rule-pack file (.twrules) into the project, as the policy allows (FR-RUL-02).
   * Protocol 0.11.
   */
  installRulePack(file: FileInput, reason: string): Promise<AuditEntry[]>;
  listAudit(q: AuditQuery): Promise<Page<AuditEntry>>;
  verifyAudit(): Promise<ChainReport>;
  /**
   * The `resample` step kind is protocol 0.14, `calculate` 0.15, `join` with the preview's
   * `unmatched` 0.16, `local_time` with the preview's `localTime` 0.41, `gas_properties` with the
   * preview's `gas` 0.51, `lng_energy` with the preview's `lng` 0.52, `boil_off` with the preview's
   * `boilOff` 0.54, and `cargo_emissions` with the preview's `emissions` 0.55.
   */
  previewStep(datasetId: DatasetId, s: StepInput): Promise<StepPreview>;
  /**
   * Result: StepResult. The `resample` step kind is protocol 0.14, `calculate` 0.15, `join` 0.16,
   * `local_time` with the result's `localTime` 0.41, `gas_properties` with the result's `gas` 0.51,
   * `lng_energy` with the result's `lng` 0.52, `boil_off` with the result's `boilOff` 0.54, and
   * `cargo_emissions` with the result's `emissions` 0.55.
   */
  applyStep(datasetId: DatasetId, s: StepInput, reason: string): Promise<JobHandle>;
  removeStep(datasetId: DatasetId, stepId: StepId, reason: string): Promise<AuditEntry>;
  listUnits(q?: { quantity?: QuantityKind; compatibleWith?: string }): Promise<UnitInfo[]>;
  /** The packs check runs use: the built-in ones, then those installed in the open project (protocol 0.11). */
  listRulePacks(): Promise<RulePack[]>;
  /** The coordinate reference systems a transformation step can use (FR-PRC-02). Protocol 0.7. */
  listCrs(): Promise<CrsInfo[]>;
  /**
   * The register of calculation methods (FR-PRC-05, SAD decision D-42): each method the engine
   * computes with, its sources, the range it applies to and its reference cases, with the version
   * and SHA-256 of the register's file. Protocol 0.40.
   */
  listMethods(): Promise<MethodRegister>;
  /**
   * The time zones a local-time step may name (SAD decision D-43): those of the IANA Time Zone
   * Database with the offsets each keeps, the other names that lead to them and the countries they
   * name, with the release and the SHA-256 of the registry's file. Protocol 0.41.
   */
  listTimeZones(): Promise<TimeZoneList>;
  /**
   * The components a gas-properties step may name (SAD decision D-53): each with its formula and
   * the other names a header may use, with the standard whose data the step calculates from, and
   * the release and SHA-256 of the data's file. Protocol 0.51. `lng` is protocol 0.52: which of them
   * an LNG step may name (D-54), with the same of its density method's data, and its limits.
   */
  listGasComponents(): Promise<GasComponentList>;
  /**
   * The fuels, the tables of emission factors and the global warming potentials that a step which
   * adds up the emissions of cargoes may name (SAD decision D-57), each with its source, and the
   * release and SHA-256 of the data's file. Protocol 0.55.
   */
  listEmissionFactors(): Promise<EmissionFactorList>;
  /**
   * Compares two datasets, two stages of one or two periods (FR-AUD-05); nothing is recorded.
   * Result: Comparison. Protocol 0.13. `split`, which says where one value's difference comes from
   * (D-55), is protocol 0.53.
   */
  compareDatasets(req: CompareRequest): Promise<JobHandle>;
  /**
   * The figures of a daily or monthly report of a dataset's output (SAD decision D-52); nothing is
   * recorded. exportData writes the same report as a workbook. Result: ProductionReport. Protocol 0.50.
   */
  productionReport(req: ReportRequest): Promise<JobHandle>;
  /**
   * What is stated of each LNG cargo by an emissions step of a dataset (SAD decision D-57); nothing
   * is recorded. exportData writes the same statements, a PDF for each cargo. Result:
   * EmissionStatements. Protocol 0.55.
   */
  emissionStatements(req: StatementRequest): Promise<JobHandle>;
  listExportProfiles(datasetId: DatasetId): Promise<ExportProfileStatus[]>;
  /** Result: ExportResult. */
  exportData(req: ExportRequest): Promise<JobHandle>;
  /**
   * Exports an output of the project's methane reconciliation as a validated package (FR-MET-12,
   * SAD decision D-40): the reconciliation is worked out again from the project's rows as its
   * settings say, the output is written and read back, and the package, with its README, manifest,
   * audit log and checksums, is re-opened and verified before it is offered and recorded. Analysts
   * only. Result: MethaneExportResult. Protocol 0.36: the reconciliation report; protocol 0.37:
   * the OGMP 2.0 reconciliation workbook; protocol 0.38: the verifier evidence package.
   */
  exportMethane(req: MethaneExportRequest): Promise<JobHandle>;
  cancelJob(jobId: JobId): Promise<void>;
  /**
   * Asks a running job to pause at its next pause point, where it reports progress (NFR-05, SAD
   * decision D-33); the `job.paused` event says when it has. A step, a recipe run or a comparison
   * is refused, even one that has just ended; any other job that has ended, or is paused, is left
   * as it is. Protocol 0.24.
   */
  pauseJob(jobId: JobId): Promise<void>;
  /** Lets a paused job go on, or takes back a pause it has not reached yet. Protocol 0.24. */
  resumeJob(jobId: JobId): Promise<void>;
  jobOutcome(jobId: JobId): Promise<JobOutcome<unknown>>;
  /** The user's mapping templates, by name (FR-IMP-06). Protocol 0.4. */
  listMappingTemplates(): Promise<MappingTemplate[]>;
  /**
   * Saves how a dataset's columns are read, as a template later files with the same columns use.
   * A template of the same name is replaced.
   */
  saveMappingTemplate(o: { datasetId: DatasetId; name: string }): Promise<MappingTemplate>;
  deleteMappingTemplate(id: TemplateId): Promise<void>;
  /**
   * Saves a dataset's checks, steps and export as a recipe (FR-RCP-01..03, protocol 0.5): no data,
   * only column names, types and units, steps, rule packs, the export profile, and the issues as
   * rule IDs, column names and counts.
   */
  saveRecipe(o: {
    datasetId: DatasetId;
    name: string;
    export: { profile: ExportProfileId; neutralizeFormulas: boolean } | null;
  }): Promise<SavedRecipe>;
  /** Reads a .twr file and says how it would run on a dataset, changing nothing. */
  planRecipe(datasetId: DatasetId, file: FileInput): Promise<RecipePlan>;
  /** Result: RecipeRun. Applies the recipe's steps, runs its checks and compares the issues with its baseline. */
  applyRecipe(datasetId: DatasetId, file: FileInput, reason: string): Promise<JobHandle>;
  /**
   * Unsaved work an earlier session left behind (FR-PRJ-03, protocol 0.6), or null. Engines that
   * keep no recovery journal always answer null.
   */
  recoveryInfo(): Promise<RecoveryInfo | null>;
  /** Result: ProjectOpenReport. Rebuilds that work as this session's project. */
  recoverProject(): Promise<JobHandle>;
  /** Deletes that work for good. */
  discardRecovery(): Promise<void>;
}

/** What the engine tells the UI without being asked. */
export type EngineEvent =
  | { type: 'job.progress'; jobId: JobId; progress: JobProgress }
  | { type: 'job.done'; jobId: JobId }
  | { type: 'job.failed'; jobId: JobId; error: EngineErrorData }
  | { type: 'job.cancelled'; jobId: JobId }
  /** The job stopped at a pause point (protocol 0.24). */
  | { type: 'job.paused'; jobId: JobId }
  /** A paused job went on (protocol 0.24). */
  | { type: 'job.resumed'; jobId: JobId }
  | {
      type: 'project.changed';
      what: ('project' | 'datasets' | 'schema' | 'issues' | 'audit' | 'steps' | 'exports')[];
      datasetId?: DatasetId;
    }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string; at: IsoUtc };

/** An engine implementation: the API plus a subscription to its events. */
export type EngineImpl = EngineApi & { on(cb: (e: EngineEvent) => void): () => void };

export type RpcRequest = { kind: 'call'; id: number; method: keyof EngineApi; params: unknown[] };
export type RpcResponse =
  | { kind: 'result'; id: number; ok: true; value: unknown }
  | { kind: 'result'; id: number; ok: false; error: EngineErrorData };
export type RpcEvent = { kind: 'event'; event: EngineEvent };

/** The part of MessagePort, Worker and DedicatedWorkerGlobalScope that the RPC needs. */
export interface MessagePortLike {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', l: (e: MessageEvent) => void): void;
  removeEventListener(type: 'message', l: (e: MessageEvent) => void): void;
  start?(): void;
}

/** Carries calls and events between an EngineClient and an engine, whatever lies in between. */
export interface Transport {
  call(method: keyof EngineApi, params: unknown[]): Promise<unknown>;
  onEvent(cb: (e: EngineEvent) => void): () => void;
  close(): void;
}

/**
 * Every EngineApi method, as a runtime list: serve() answers only these, so a message cannot reach
 * `on` or any other property of the implementation. The compiler proves the list complete.
 */
export const ENGINE_METHODS = [
  'hello',
  'newProject',
  'getProject',
  'setProfile',
  'openProject',
  'saveProject',
  'sniff',
  'importFile',
  'getSchema',
  'getRows',
  'getColumnStats',
  'getColumnStates',
  'getPlaces',
  'getDensity',
  'getSeries',
  'explainCell',
  'runChecks',
  'listIssues',
  'listOccurrences',
  'getHealth',
  'getMethaneHierarchy',
  'reconcile',
  'getReconciliationSite',
  'attribute',
  'decide',
  'installRulePack',
  'listAudit',
  'verifyAudit',
  'previewStep',
  'applyStep',
  'removeStep',
  'listUnits',
  'listRulePacks',
  'listCrs',
  'listMethods',
  'listTimeZones',
  'listGasComponents',
  'listEmissionFactors',
  'compareDatasets',
  'productionReport',
  'emissionStatements',
  'listExportProfiles',
  'exportData',
  'exportMethane',
  'cancelJob',
  'pauseJob',
  'resumeJob',
  'jobOutcome',
  'listMappingTemplates',
  'saveMappingTemplate',
  'deleteMappingTemplate',
  'saveRecipe',
  'planRecipe',
  'applyRecipe',
  'recoveryInfo',
  'recoverProject',
  'discardRecovery',
] as const satisfies readonly (keyof EngineApi)[];

type MissingMethod = Exclude<keyof EngineApi, (typeof ENGINE_METHODS)[number]>;
// Fails to compile, naming the method, when EngineApi gains a method the list above lacks.
const _everyMethodListed: [MissingMethod] extends [never] ? true : MissingMethod = true;
void _everyMethodListed;

const METHOD_NAMES: ReadonlySet<string> = new Set(ENGINE_METHODS);

/**
 * The calls that change the project or start a job. While a job is paused, or asked to pause, both
 * engines refuse them with JOB_PAUSED (SAD decision D-33): the browser engine runs changes one at a
 * time, so they would otherwise wait for the paused job. Reads, previews and the job calls go on.
 */
export const HELD_WHILE_PAUSED = [
  'newProject',
  'setProfile',
  'openProject',
  'saveProject',
  'importFile',
  'runChecks',
  'decide',
  'installRulePack',
  'applyStep',
  'removeStep',
  'compareDatasets',
  'productionReport',
  'emissionStatements',
  'reconcile',
  'attribute',
  'exportData',
  'exportMethane',
  'applyRecipe',
  'recoverProject',
] as const satisfies readonly (keyof EngineApi)[];

export function isEngineMethod(v: unknown): v is keyof EngineApi {
  return typeof v === 'string' && METHOD_NAMES.has(v);
}
