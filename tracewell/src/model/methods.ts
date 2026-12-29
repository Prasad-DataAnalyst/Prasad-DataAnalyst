/**
 * The register of calculation methods (FR-PRC-05, SAD decision D-42): each method the engines
 * compute with, the sources it is cited from, the range it applies to and its reference cases. It
 * is a versioned file that both engines read (src/engine/methods-<version>.json), kept byte for
 * byte once released, so a change is a new version; listMethods gives it with the SHA-256 of its
 * file (protocol 0.40).
 *
 * A function case is run by each engine's own tests through that engine's function; a dataset case
 * is run through the engine protocol by the conformance suites, in both engines: its CSV imported,
 * its steps applied and what it expects read back, the figures of a report among it.
 */
import type { JsonValue } from './ids';
import type { ReportFigures, ReportSettings } from './report';
import type { CellValue } from './values';

/** Where a method belongs, in the order the register lists them. */
export const METHOD_CATEGORIES = [
  'units',
  'coordinates',
  'time',
  'calculation',
  'gas',
  'resampling',
  'checks',
  'quality',
  'comparison',
  'reports',
  'methane',
] as const;
export type MethodCategory = (typeof METHOD_CATEGORIES)[number];

/** The functions a function case may name; each engine's tests run every one through its own code. */
export const METHOD_FUNCTIONS = [
  'geographic_to_geocentric',
  'geocentric_to_geographic',
  'helmert',
  'tm_forward',
  'tm_reverse',
  'tm_round_trip',
  'lcc2_forward',
  'lcc2_reverse',
  'xoshiro128ss',
  'normal_draws',
  'lognormal_spread',
  'lognormal_draws',
  'percentile',
  'site_run_time',
  'reconcile_site',
  'tangent_plane',
  'health_score',
  'compare_values',
  'split_difference',
] as const;
export type MethodFunction = (typeof METHOD_FUNCTIONS)[number];

/**
 * The most a result may differ from the reference: one figure for every output, or one for each: an
 * output of a function, a column of a dataset or a value of a report.
 */
export type MethodTolerance = number | Record<string, number>;

/** A reference case run through one of the engine's functions. */
export interface FunctionCase {
  title: string;
  /** Where the expected values come from. */
  source: string;
  kind: 'function';
  function: MethodFunction;
  input: Record<string, JsonValue>;
  /** The outputs checked: a number, or a list of numbers, each. */
  expect: Record<string, number | number[]>;
  tolerance: MethodTolerance;
}

/**
 * What a report gives of one of its values: of the series its columns' values name, or of all of them
 * for null. Only the figures given are checked; null expects that there is none.
 */
export type ReportExpectation = { value: string; series: CellValue[] | null } & Partial<ReportFigures>;

/**
 * What a dataset case reads back: a column of the output by name, with its unit when `unit` is
 * given (null for none) and its values in row order; or the rows a rule flags, counted from 1 as
 * the data rows under the header, in one column when `column` is given; or the figures of a daily or
 * monthly report of the output, whose settings name the columns too.
 */
export type DatasetExpectation =
  | { column: string; unit?: string | null; values: CellValue[] }
  | { rule: string; column?: string; rows: number[] }
  | { report: ReportSettings; figures: ReportExpectation[] };

/** What every dataset case has: the CSV's lines and the steps, with columns named, not given by ID. */
interface DatasetCaseBase {
  title: string;
  source: string;
  kind: 'dataset';
  csv: string[];
  steps: Record<string, JsonValue>[];
}

/** A reference case run through the engine protocol: what it reads back, or the code that refuses its last step. */
export type DatasetCase = DatasetCaseBase &
  ({ expect: DatasetExpectation[]; tolerance: MethodTolerance } | { refusal: string });

export type MethodCase = FunctionCase | DatasetCase;

export interface CalculationMethod {
  /** Lowercase words joined by hyphens, such as 'unit-conversion'. */
  id: string;
  name: string;
  category: MethodCategory;
  /** The product requirements it serves, such as 'FR-PRC-01'. */
  requirements: string[];
  description: string;
  formula: string;
  sources: string[];
  /** The range it applies to and its accuracy there, as the reference cases check them. */
  applicability: string;
  /** Where the product uses it, as the interface names those places. */
  usedBy: string[];
  cases: MethodCase[];
}

/** The register's file as written. */
export interface MethodRegisterFile {
  format: 'tracewell-methods';
  version: string;
  basis: string;
  methods: CalculationMethod[];
}

/** The register as listMethods gives it: its file's version and SHA-256, and its methods in order. */
export interface MethodRegister {
  version: string;
  sha256: string;
  basis: string;
  methods: CalculationMethod[];
}
