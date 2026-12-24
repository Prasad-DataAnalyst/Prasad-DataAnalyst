/**
 * How Help › Calculation methods… writes the register's reference cases (FR-PRC-05, SAD decision
 * D-42): what each case puts in, what it expects and how near a result must come. Figures are
 * written as the register states them, in full and not as the language in use writes numbers,
 * because a reference value rounded for display would no longer be the one the tests check.
 */
import type {
  CellValue,
  DatasetExpectation,
  MethodCase,
  MethodCategory,
  MethodTolerance,
  ReportExpectation,
} from '@tw/model';
import { msg, type Translate } from '@tw/ui-shell';

/** The register's categories, as the dialog heads them. */
export const CATEGORY_TEXT: Readonly<Record<MethodCategory, string>> = {
  units: msg('Units'),
  coordinates: msg('Coordinates'),
  time: msg('Time zones'),
  calculation: msg('Calculated columns'),
  gas: msg('Gas and LNG'),
  resampling: msg('Resampling'),
  checks: msg('Checks'),
  quality: msg('Data quality'),
  comparison: msg('Comparison'),
  reports: msg('Reports'),
  methane: msg('Methane'),
};

function figures(v: number | number[]): string {
  return Array.isArray(v) ? v.map(String).join(', ') : String(v);
}

function cellText(v: CellValue, t: Translate): string {
  if (v === null) return t('empty');
  if (typeof v !== 'object') return String(v);
  if ('date' in v) return v.date;
  if ('datetime' in v) return v.datetime;
  return JSON.stringify(v);
}

/** How near a result must come: exactly, or within a figure, one for every output or one each. */
export function toleranceText(tolerance: MethodTolerance, t: Translate): string {
  const within = (x: number) => (x === 0 ? t('exactly') : t('within ±{tolerance}', { tolerance: String(x) }));
  if (typeof tolerance === 'number') return within(tolerance);
  return Object.entries(tolerance)
    .map(([name, x]) => t('{output} {within}', { output: name, within: within(x) }))
    .join('; ');
}

const numberText = (v: number | null, t: Translate) => (v === null ? t('none') : String(v));

/** The figures a case expects of one value of a report, such as "Oil, all series: day = 12, total = 30". */
function reportedText(x: ReportExpectation, t: Translate): string {
  const { value, series, amount, ...figures } = x;
  const given = Object.entries(figures).map(([name, v]) => `${name} = ${numberText(v, t)}`);
  if (amount === null) given.push(`amount = ${t('none')}`);
  else if (amount !== undefined) {
    given.push(...Object.entries(amount).map(([name, v]) => `amount.${name} = ${numberText(v, t)}`));
  }
  const of = series === null ? t('all series') : series.map((v) => cellText(v, t)).join(', ');
  return t('{value}, {series}: {figures}', { value, series: of, figures: given.join(', ') });
}

function expectationLines(e: DatasetExpectation, t: Translate): string[] {
  if ('report' in e) return e.figures.map((x) => reportedText(x, t));
  if ('rule' in e) {
    const rows = e.rows.length === 0 ? t('none') : e.rows.join(', ');
    return [
      e.column === undefined
        ? t('Rows {rule} flags: {rows}', { rule: e.rule, rows })
        : t('Rows {rule} flags in {column}: {rows}', { rule: e.rule, column: e.column, rows }),
    ];
  }
  const values = e.values.map((v) => cellText(v, t)).join(', ');
  if (e.unit === undefined) return [t('{column}: {values}', { column: e.column, values })];
  return [
    e.unit === null
      ? t('{column}, with no unit: {values}', { column: e.column, values })
      : t('{column} in {unit}: {values}', { column: e.column, unit: e.unit, values }),
  ];
}

/** What a case expects: one line per output or per value of a report, or the refusal. */
export function expectedLines(c: MethodCase, t: Translate): string[] {
  if (c.kind === 'function') return Object.entries(c.expect).map(([name, v]) => `${name} = ${figures(v)}`);
  if ('refusal' in c) return [t('Refused with {code}', { code: c.refusal })];
  return c.expect.flatMap((e) => expectationLines(e, t));
}

/** How near the case's results must come; null for a refusal, which is a code, not a figure. */
export function caseTolerance(c: MethodCase, t: Translate): string | null {
  if (c.kind === 'dataset' && 'refusal' in c) return null;
  return toleranceText(c.tolerance, t);
}

/**
 * What the case puts in, as the register states it: a function's input, or the file's lines, then
 * the steps and the settings of each report.
 */
export function caseInput(c: MethodCase): string {
  if (c.kind === 'function') return JSON.stringify(c.input, null, 1);
  const reports = 'refusal' in c ? [] : c.expect.flatMap((e) => ('report' in e ? [{ report: e.report }] : []));
  const then = [...c.steps, ...reports].map((x) => JSON.stringify(x));
  return [...c.csv, ...(then.length === 0 ? [] : ['', ...then])].join('\n');
}
