/**
 * Issues (SAD section 7.7): grouped per (rule, dataset, columns) with the affected rows held as a
 * set, so a million missing values is one issue with drill-down.
 */
import type { EngineText } from './errors';
import type { AuditSeq, ColumnId, DatasetId, IsoUtc, IssueId, JsonValue, RowId } from './ids';
import type { IssueDelta } from './recipes';
import type { RuleCategory, Severity } from './rules';
import type { CellValue } from './values';

/** What a check primitive reports, before the engine merges it into issue state. */
export interface IssueDraft {
  ruleId: string;
  ruleVersion: string;
  packId: string;
  severity: Severity;
  category: RuleCategory;
  datasetId: DatasetId;
  columns: ColumnId[];
  scope: 'rows' | 'column' | 'dataset';
  /** Sorted and unique. */
  rows: RowId[];
  message: string;
  /** The message's template and values, for the interface to translate (protocol 0.22). */
  messageText?: EngineText;
  detail?: Record<string, JsonValue>;
}

/** A compact row set for transport. */
export interface RowRanges {
  count: number;
  /** Inclusive ranges, capped at 1,000; `count` is always exact. */
  ranges: [RowId, RowId][];
}

export interface IssueComment {
  seq: AuditSeq;
  at: IsoUtc;
  by: string;
  text: string;
}

export interface Issue {
  id: IssueId;
  ruleId: string;
  ruleVersion: string;
  packId: string;
  severity: Severity;
  category: RuleCategory;
  datasetId: DatasetId;
  columns: ColumnId[];
  scope: 'rows' | 'column' | 'dataset';
  /**
   * The rule's title, the message, and the rule's explanation and source, each followed by its
   * template and values for the interface to translate (protocol 0.22); the rule's own text is its
   * template. Absent when the rule is not one the project has.
   */
  title: string;
  titleText?: EngineText;
  message: string;
  messageText?: EngineText;
  explanation: string;
  explanationText?: EngineText;
  source: string;
  sourceText?: EngineText;
  /** 'resolved' when nothing is open; 'open' when nothing is decided or fixed; otherwise 'partly_resolved'. */
  status: 'open' | 'partly_resolved' | 'resolved';
  counts: { flagged: number; open: number; accepted: number; excluded: number; fixed: number };
  openRows: RowRanges;
  comments: IssueComment[];
  /** Who the issue is assigned to, by name (FR-VAL-04), or null. */
  assignee: string | null;
  firstSeenSeq: AuditSeq;
  lastCheckedSeq: AuditSeq;
  /**
   * Against the baseline of the recipe last run on the dataset (FR-RCP-02): the issue is new, its
   * count changed (`previous` is the baseline count), or it is unchanged. Absent without a recipe.
   */
  delta?: { state: IssueDelta; previous: number | null };
}

/** One flagged cell or row of an issue, for drill-down. */
export interface IssueOccurrence {
  issueId: IssueId;
  rowId: RowId;
  columnId: ColumnId | null;
  value: CellValue;
  raw: string | null;
  /** Source locator, e.g. 'line 1042', 'Sheet1!C17' or 'feature 12'. */
  locator: string;
  /** The locator's template and values, for the interface to translate (protocol 0.21). */
  locatorText?: EngineText;
  state: 'open' | 'accepted' | 'excluded' | 'fixed';
  decidedBy: AuditSeq | null;
}

export interface IssueQuery {
  datasetId?: DatasetId;
  severity?: Severity[];
  status?: Issue['status'][];
  ruleId?: string;
  columnId?: ColumnId;
  text?: string;
  /** Only issues with these comparisons against the recipe's baseline (FR-RCP-02). */
  delta?: IssueDelta[];
  sort?: 'severity' | 'rule' | 'count' | 'column';
  offset?: number;
  limit?: number;
}

/** One rule category of a dataset's health (FR-VAL-05). */
export interface HealthCategory {
  category: RuleCategory;
  /** 0 to 100 with one decimal, rounded down, so 100 means no row is affected. */
  score: number;
  /** Rows open in at least one error or warning issue of this category. */
  affectedRows: number;
  /** Error and warning issues of this category with something open, whatever their scope. */
  openIssues: number;
}

/**
 * The data health score of a dataset (FR-VAL-05): the share of its rows that no open error or
 * warning concerns. Accepted and excluded rows no longer count against it; notes never do. Issues
 * about a whole column or the dataset are counted in `openIssues` but affect no row.
 */
export interface DatasetHealth {
  datasetId: DatasetId;
  /** False until checks have run on the dataset; the scores are null until then. */
  checked: boolean;
  /** The rows counted: the dataset's rows that are not excluded. */
  rows: number;
  affectedRows: number;
  score: number | null;
  /** Every data category, in a fixed order. */
  categories: (Omit<HealthCategory, 'score'> & { score: number | null })[];
}
