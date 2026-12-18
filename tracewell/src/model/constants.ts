/** Product-wide constants. Format limits are the destination's documented limits, not tuning knobs. */

export const APP_NAME = 'Tracewell';

/** Excel's 1,048,576 rows minus the header row; beyond it data is delivered as CSV (TW-EXP-002). */
export const EXCEL_MAX_DATA_ROWS = 1_048_575;

/** Excel's maximum characters in one cell; longer text moves the column to a CSV side file. */
export const EXCEL_MAX_CELL_CHARS = 32_767;

/** Sniffing reads at most 1 MiB, so the first preview is fast for any file size. */
export const PREVIEW_MAX_BYTES = 1_048_576;

/** Largest row window one protocol call returns. */
export const ROW_WINDOW_MAX = 1000;

/** The most features one answer to getPlaces gives, and how many it gives when not asked. */
export const PLACES_MAX = 100_000;
export const PLACES_DEFAULT = 50_000;

/** The finest level of the Web Mercator grid a density answer counts in (getDensity). */
export const DENSITY_LEVEL_MAX = 22;

/** The most columns one chart plots (getSeries). */
export const SERIES_MAX = 6;

/**
 * The most spans a chart's x range is divided into, and how many when not asked (getSeries): a
 * series keeps at most four points in each, so a span is about one pixel column.
 */
export const SERIES_BUCKETS_MAX = 4096;
export const SERIES_BUCKETS_DEFAULT = 1000;

/** Rows per batch; jobs yield and check for cancellation between batches. */
export const BATCH_ROWS = 65_536;

/**
 * Sheets read as one dataset locate a row by the sheet's position among them times this, plus its
 * 1-based sheet row (SAD decision D-48). A sheet has at most 1,048,576 rows.
 */
export const SHEET_ROW_STRIDE = 10_000_000;

/** A reason needs at least this many non-space characters (SAD section 9.2). */
export const MIN_REASON_LENGTH = 3;

/** The genesis `prev` hash of a project's audit chain is SHA-256(AUDIT_GENESIS_PREFIX + projectId). */
export const AUDIT_GENESIS_PREFIX = 'tracewell-audit-v1:';
