/**
 * How Methane › Reconcile writes its figures (SAD decision D-36), shared by its tables and its gap
 * chart: rates and ratios to three significant digits and hours to the tenth, as the language in
 * use writes numbers.
 */
import type { Agreement, Estimate } from '@tw/model';
import { currentLocale, msg, type Translate } from '@tw/ui-shell';

export const AGREEMENT_TEXT: Readonly<Record<Agreement, string>> = {
  agree: msg('Agree within the range'),
  higher: msg('Measured higher'),
  lower: msg('Measured lower'),
};

/** A rate or a ratio to three significant digits, as the locale writes it. */
export function figure(n: number): string {
  return new Intl.NumberFormat(currentLocale().formats, { maximumSignificantDigits: 3 }).format(n);
}

/** Hours to the tenth, as the locale writes them: a site's hours are read as recorded. */
export function hoursFigure(n: number): string {
  return new Intl.NumberFormat(currentLocale().formats, { maximumFractionDigits: 1 }).format(n);
}

/** A rate and its 95% range in kg/h, as one phrase. */
export function estimateText(e: Estimate, t: Translate): string {
  return t('{value} kg/h ({low} to {high})', { value: figure(e.value), low: figure(e.low), high: figure(e.high) });
}
