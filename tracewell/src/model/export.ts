/**
 * Export vocabulary (SAD section 10): profiles are named by destination, and every package is
 * read back and re-verified before it is offered.
 */
import type { Assumption } from './detection';
import type { EngineText } from './errors';
import type { FileTarget } from './formats';
import type { AuditSeq, ColumnId, DatasetId, FileId, IsoUtc, ProjectId, RowId, Sha256Hex } from './ids';
import type { Conventions } from './conventions';
import type { MethaneRoleKind, RunCondition } from './methane';
import type { ReconciliationDataset, ReconciliationSettings, RowNote, SkipReason } from './reconciliation';
import type { ExportedReport, ReportSettings } from './report';
import type { SignOff } from './review';
import type { ExportedStatements, StatementSettings } from './statement';
import type { RulePackRef } from './rules';
import type { Step } from './steps';
import type { LogicalType } from './values';

export type ExportProfileId =
  | 'excel'
  | 'production-report'
  | 'emissions-statement'
  | 'csv'
  | 'bi'
  | 'parquet'
  | 'geojson'
  | 'shapefile'
  | 'kml'
  | 'flatgeobuf'
  | 'geopackage'
  | 'pdf';

export interface ExportProfile {
  id: ExportProfileId;
  label: string;
  destinations: string[];
  dataExtension: '.xlsx' | '.csv' | '.parquet' | '.geojson' | '.shp' | '.kml' | '.fgb' | '.gpkg' | '.pdf';
  description: string;
}

export interface ExportProfileStatus {
  profile: ExportProfile;
  available: boolean;
  /** Why the profile is unavailable, e.g. GeoJSON for data that is not WGS84 (TW-EXP-003). */
  reason?: string;
  /** The reason's template and values, for the interface to translate (protocol 0.21); `fixText` the fix's. */
  reasonText?: EngineText;
  fix?: string;
  fixText?: EngineText;
  substitutions: Substitution[];
}

export interface ExportRequest {
  datasetId: DatasetId;
  profile: ExportProfileId;
  baseName?: string;
  target?: FileTarget;
  /**
   * CSV data files only: put an apostrophe in front of text that a spreadsheet program would run
   * as a formula (text starting with = + - @, tab or carriage return). Read-back removes it again.
   * The Power BI and Tableau profile never does: neither tool runs formulas, and the apostrophe
   * would show in every visual (decision D-41).
   */
  neutralizeFormulas?: boolean;
  /** What the daily or monthly report covers; that profile needs it and no other uses it (protocol 0.50). */
  report?: ReportSettings;
  /** What the emissions statements state and of which cargoes; that profile needs it and no other uses it (protocol 0.55). */
  statement?: StatementSettings;
}

/** Settings that change how values are written, recorded in the manifest. */
export interface ExportOptions {
  neutralizeFormulas: boolean;
}

/** A format-limit substitution (TW-EXP-002), e.g. more than 1,048,575 rows delivered as CSV. */
export interface Substitution {
  ruleId: 'TW-EXP-002';
  what: string;
  why: string;
  instead: string;
}

export interface ValidationCheck {
  id:
    | 'RB-OPEN'
    | 'RB-ROWS'
    | 'RB-HEADER'
    | 'RB-VALUES'
    | 'RB-CSV-ENCODING'
    | 'RB-XLSX-TYPES'
    | 'RB-XLSX-STRUCTURE'
    | 'RB-XLSX-VALUES'
    | 'RB-REPORT-TOTALS'
    | 'RB-GEOJSON-STRUCTURE'
    | 'RB-SHP-STRUCTURE'
    | 'RB-SHP-GEOMETRY'
    | 'RB-KML-STRUCTURE'
    | 'RB-KML-GEOMETRY'
    | 'RB-FGB-STRUCTURE'
    | 'RB-FGB-GEOMETRY'
    | 'RB-GPKG-STRUCTURE'
    | 'RB-GPKG-GEOMETRY'
    | 'RB-PARQUET-TYPES'
    | 'RB-PDF-STRUCTURE'
    | 'RB-PDF-TEXT'
    | 'RB-PDF-CONTENT'
    | 'RB-JSON-CONTENT'
    | 'RB-BI-FIELDS'
    | 'RB-BI-SCRIPT'
    | 'RB-PKG-CHECKSUMS'
    | 'RB-PKG-CONTENTS';
  ok: boolean;
  detail: string;
  file?: string;
}

export interface ValidationReport {
  ok: boolean;
  checks: ValidationCheck[];
}

export interface ExportColumn {
  id: ColumnId;
  name: string;
  /** 'Name [unit]', or just the name when there is no unit. */
  header: string;
  type: LogicalType;
  unit: string | null;
  /** Column digest (SAD section 9.4). */
  sha256: Sha256Hex;
}

export interface OriginalFileInfo {
  fileId: FileId;
  name: string;
  size: number;
  mediaType: string;
  /** The `source.add` audit entry that added the file. */
  addedSeq: AuditSeq;
}

export interface ExportManifest {
  format: 'tracewell-export';
  formatVersion: '0.1';
  exportId: string;
  createdAt: IsoUtc;
  appVersion: string;
  owner: string;
  profile: ExportProfileId;
  project: { id: ProjectId; name: string };
  dataset: {
    id: DatasetId;
    name: string;
    rowCount: number;
    partial: boolean;
    columns: ExportColumn[];
    viewDigest: Sha256Hex;
  };
  sources: OriginalFileInfo[];
  rulePacks: RulePackRef[];
  unitRegistry: { version: string; sha256: Sha256Hex };
  steps: Step[];
  excludedRows: number;
  openIssues: { error: number; warning: number; note: number };
  assumptions: Assumption[];
  substitutions: Substitution[];
  /** Absent in packages written before slice 2. */
  options?: ExportOptions;
  /** What a daily or monthly report covers, for that profile (SAD decision D-52). */
  report?: ExportedReport;
  /** What the emissions statements state of each cargo, for that profile (SAD decision D-57). */
  statement?: ExportedStatements;
  /** The project's conventions, when at least one is set (FR-CNV-02). */
  conventions?: Conventions;
  /** The dataset's latest sign-off, when it has one (FR-AUD-04). */
  signOff?: SignOff;
  files: { path: string; size: number; sha256: Sha256Hex; role: 'data' | 'readme' | 'audit' | 'issues' | 'manifest' }[];
  validation: ValidationReport;
  auditHead: { seq: AuditSeq; hash: Sha256Hex };
}

export interface ExportResult {
  exportId: string;
  ok: boolean;
  packageName: string;
  /** null when validation failed and no package is offered. */
  packageSha256: Sha256Hex | null;
  size: number;
  bytes?: Uint8Array;
  /** Where the package was written, when the request named a file or it was too large to hand back. */
  path?: string;
  manifest: ExportManifest;
  validation: ValidationReport;
}

/**
 * An export as the project lists it: a dataset's, or one of the outputs of the project's methane
 * reconciliation, which names no dataset (protocol 0.36).
 */
export interface ExportRecord {
  exportId: string;
  profile: ExportProfileId | MethaneOutputId;
  /** The dataset exported; absent for an output of the methane reconciliation. */
  datasetId?: DatasetId;
  packageName: string;
  packageSha256: Sha256Hex;
  createdAt: IsoUtc;
  ok: boolean;
}

// ---------------------------------------------------------------------------------------------
// Methane outputs (FR-MET-12, SAD decision D-40)

/**
 * The outputs of the project's methane reconciliation, each delivered as a package that is read
 * back and verified before it is offered, as a dataset's export is. Protocol 0.36: the
 * reconciliation report; protocol 0.37: the OGMP 2.0 reconciliation workbook; protocol 0.38: the
 * verifier evidence package.
 */
export type MethaneOutputId = 'reconciliation-report' | 'ogmp-workbook' | 'verifier-package';

export interface MethaneExportRequest {
  output: MethaneOutputId;
  /** The package's name, before its export ID; the project's name when left out. */
  baseName?: string;
  target?: FileTarget;
}

/** A dataset's run signal as a methane export records it: its columns by name, and what counts as running. */
export interface MethaneRunSignal {
  column: string;
  /** The column of the readings' dates or date-times. */
  time: string;
  /** The column that names the equipment; null when the readings are of the site itself. */
  equipment: string | null;
  condition: RunCondition;
}

/** A dataset the reconciliation read, as a methane export records it. */
export interface MethaneExportDataset {
  id: DatasetId;
  name: string;
  kind: MethaneRoleKind;
  /** The technology its measurements were made with; null for the other roles. */
  technology: string | null;
  /** What its operating hours are worked out from, when that is a run signal (protocol 0.48). */
  runSignal?: MethaneRunSignal;
  use: ReconciliationDataset['use'];
  /** The rows of its working stage, and those the reconciliation counted. */
  rows: number;
  counted: number;
  /** The file it was imported from, whose SHA-256 is its file ID; null when the project does not hold it. */
  source: OriginalFileInfo | null;
}

/**
 * A visit the reconciliation counted: one dataset's site-level measurements of a site on one UTC
 * day, with the rate the site's measured rate is the mean of (protocol 0.37).
 */
export interface MethaneExportVisit {
  site: string;
  datasetId: DatasetId;
  technology: string;
  /** YYYY-MM-DD. */
  day: string;
  /** In kg/h: the sum of its groups' mean rates, each non-detect at half its technology's threshold. */
  rate: number;
  rows: number;
  nonDetects: number;
}

/** How a row the reconciliation counted was counted (protocol 0.38), a run signal's reading by what it says (0.48). */
export type MethaneCountedAs =
  | 'inventory'
  | 'operations'
  | 'running'
  | 'stopped'
  | 'state-unknown'
  | 'detection'
  | 'non-detect'
  | 'screening-detection'
  | 'screening-non-detect';

/**
 * What the reconciliation made of one row of a dataset it read, for the verifier package
 * (protocol 0.38): left out and why, or counted towards a site, with what was read and assumed.
 */
export type MethaneRowOutcome =
  | {
      row: RowId;
      outcome: 'left-out';
      reason: SkipReason;
      /** The site the row names or is attributed to; null when it has none. */
      site: string | null;
    }
  | {
      row: RowId;
      outcome: 'counted';
      as: MethaneCountedAs;
      site: string;
      /** The UTC day it counted on, or a run signal's reading was taken on, YYYY-MM-DD; null for a row read with no time. */
      day: string | null;
      /** The inventory's source, or the source a measurement by source is grouped by. */
      source: string | null;
      /**
       * In kg/h, or in hours for operating data: for a run signal's reading, the hours of the period
       * it holds for. A non-detect's is its technology's detection threshold, which the
       * reconciliation counts at half.
       */
      value: number;
      /** The 95% uncertainty in percent applied to the rate; null where none is drawn. */
      uncertainty: number | null;
      /** What was assumed of it, in the order the reconciliation lists notes. */
      notes: RowNote[];
    };

export interface MethaneExportManifest {
  format: 'tracewell-methane-export';
  formatVersion: '0.1';
  exportId: string;
  createdAt: IsoUtc;
  appVersion: string;
  owner: string;
  output: MethaneOutputId;
  project: { id: ProjectId; name: string };
  /** The reconciliation the package holds, worked out again when the export was made. */
  reconciliation: {
    settings: ReconciliationSettings;
    periodHours: number;
    draws: number;
    sites: number;
    /** The sites whose inventory was compared with their measurements. */
    compared: number;
    investigations: number;
    /** The SHA-256 of the reconciliation's canonical JSON (SAD section 9.4), the same in either engine. */
    sha256: Sha256Hex;
  };
  /** The datasets it read, in the project's order. */
  datasets: MethaneExportDataset[];
  /**
   * The technologies it used: the built-in library the project started from, by version and the
   * SHA-256 of its file, and the SHA-256 of the canonical JSON of the project's technologies.
   */
  technologies: { library: { version: string; sha256: Sha256Hex }; count: number; sha256: Sha256Hex };
  /** The rule-packs whose coverage rules were checked. */
  rulePacks: RulePackRef[];
  /**
   * What the package's reader should know of: the coverage rules' findings, the datasets the
   * reconciliation could not use, and the sites that call for an investigation and have none.
   */
  openWarnings: { findings: number; datasets: number; sites: number };
  /**
   * The verifier package (protocol 0.38) adds the reconciliation's and the technologies' canonical
   * JSON, each dataset's rows with what the reconciliation made of them, and the source files.
   */
  files: {
    path: string;
    size: number;
    sha256: Sha256Hex;
    role: 'report' | 'workbook' | 'reconciliation' | 'technologies' | 'rows' | 'original' | 'readme' | 'audit';
  }[];
  validation: ValidationReport;
  auditHead: { seq: AuditSeq; hash: Sha256Hex };
}

export interface MethaneExportResult {
  exportId: string;
  ok: boolean;
  packageName: string;
  /** null when validation failed and no package is offered. */
  packageSha256: Sha256Hex | null;
  size: number;
  bytes?: Uint8Array;
  /** Where the package was written, when the request named a file or it was too large to hand back. */
  path?: string;
  manifest: MethaneExportManifest;
  validation: ValidationReport;
}
