/**
 * Decisions: the user's review actions. Each is validated, appended to the audit log and then
 * applied by the same reducer that replays the log (SAD section 8.1).
 */
import type { AttributionSettings } from './attribution';
import type { Conventions } from './conventions';
import type { MethaneRole, MethaneTechnology } from './methane';
import type { Investigation, ReconciliationSettings } from './reconciliation';
import type { AuditSeq, BBox, ColumnId, DatasetId, IssueId, JsonValue, RowId } from './ids';
import type { SignOffStatus } from './review';
import type { CellValue } from './values';

/** Text is parsed with the column's parser; a value is taken as already typed. */
export type CellInput = { text: string } | { value: CellValue };

export type OverridableProperty =
  | 'name'
  | 'type'
  | 'unit'
  | 'role'
  | 'nullMarkers'
  | 'dateFormat'
  | 'timezone'
  | 'crs'
  | 'encoding'
  | 'delimiter'
  | 'decimalSeparator'
  | 'headerRows'
  | 'skipLines'
  | 'sheet'
  | 'tableIndex'
  /** The sheets read as one (D-48): their names, or null to read the chosen sheet alone. */
  | 'sheets'
  /** A table's totals row (D-48): 'leave-out' or 'keep'. */
  | 'totals';

/** Every decision except a comment needs a reason of at least MIN_REASON_LENGTH non-space characters. */
export type Decision =
  | {
      kind: 'edit_cell';
      datasetId: DatasetId;
      rowId: RowId;
      columnId: ColumnId;
      value: CellInput;
      reason: string;
      issueId?: IssueId;
    }
  | { kind: 'accept_issue'; issueId: IssueId; rows: 'all' | RowId[]; reason: string }
  | { kind: 'exclude_rows'; datasetId: DatasetId; rows: RowId[] | { issueId: IssueId }; reason: string }
  | { kind: 'comment_issue'; issueId: IssueId; text: string }
  /** Assigns an issue to a person by name, or to no one (FR-VAL-04). */
  | { kind: 'assign_issue'; issueId: IssueId; assignee: string | null; reason: string }
  /** A Reviewer's sign-off stamp on a dataset as it stands (FR-AUD-04); the reason is the reviewer's statement. */
  | { kind: 'sign_off'; datasetId: DatasetId; status: SignOffStatus; reason: string }
  | {
      kind: 'override_detection';
      datasetId: DatasetId;
      columnId?: ColumnId;
      property: OverridableProperty;
      value: JsonValue;
      reason: string;
    }
  | { kind: 'set_project_area'; bbox: BBox | null; reason: string }
  /** Sets every convention at once (FR-CNV-02); a null leaves that convention unset. */
  | { kind: 'set_conventions'; conventions: Conventions; reason: string }
  /**
   * Adds a contract or sets its conventions (FR-CNV-02); conventions of null remove the contract,
   * which no dataset may still be under.
   */
  | { kind: 'set_contract'; name: string; conventions: Conventions | null; reason: string }
  /** Places a dataset under a contract, or back under the project's conventions with null. */
  | { kind: 'assign_contract'; datasetId: DatasetId; contract: string | null; reason: string }
  /**
   * Places a dataset at a site, and at one of its assets or none (FR-PRJ-05); a site of null takes
   * the dataset out of any site, and its asset is then null too.
   */
  | { kind: 'place_dataset'; datasetId: DatasetId; site: string | null; asset: string | null; reason: string }
  /**
   * Adds technology `id` to the project's methane technology library, or sets it, as `technology`
   * (whose ID must be `id`); null removes it (FR-MET-01, protocol 0.25).
   */
  | { kind: 'set_technology'; id: string; technology: MethaneTechnology | null; reason: string }
  /**
   * Gives a dataset a methane role, with the columns each part of it reads and, for measurements,
   * their technology; null takes the role away (FR-MET-02, protocol 0.26; a role's rate,
   * uncertainty, time and operating hours columns, and the operating data role, 0.27).
   */
  | { kind: 'set_methane_role'; datasetId: DatasetId; role: MethaneRole | null; reason: string }
  /**
   * Sets how the project's methane reconciliation is run: its period, the inventory's uncertainty
   * where a row states none, and the Monte Carlo draws (FR-MET-04 to FR-MET-07, protocol 0.28).
   */
  | { kind: 'set_reconciliation'; settings: ReconciliationSettings; reason: string }
  /**
   * Records what the investigation of site `site` found and the adjustment it makes to the site's
   * inventory, as `investigation` (whose site must be `site`), or changes it; null removes it
   * (FR-MET-09, protocol 0.31).
   */
  | { kind: 'set_investigation'; site: string; investigation: Investigation | null; reason: string }
  /**
   * Sets how measurements that name no site are attributed to the equipment near them: the radius,
   * the near distance and the wind tolerance (FR-MET-03, protocol 0.32).
   */
  | { kind: 'set_attribution'; settings: AttributionSettings; reason: string }
  /**
   * Moves the project to the latest releases of the built-in rule packs this version carries (SAD
   * decision D-47, protocol 0.45): later check runs run them. Recorded as rulepack.update.
   */
  | { kind: 'update_rule_packs'; reason: string }
  /**
   * Allowed targets: cell.edit, issue.accept, rows.exclude, step.apply, detection.override,
   * project.area, project.conventions, contract.set, dataset.contract, dataset.place,
   * project.technology, dataset.methane, project.reconciliation, project.investigation,
   * project.attribution.
   */
  | { kind: 'revert'; seq: AuditSeq; reason: string };
