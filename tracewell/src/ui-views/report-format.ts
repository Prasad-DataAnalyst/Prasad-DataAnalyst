/**
 * How the report view writes a daily or monthly report (SAD decision D-52): each value to the
 * decimals the engine gives it and a mean to one more, as the workbook shows them, and in the
 * reader's language what a value is and how it adds up.
 */
import type { CellValue, ProductionReport, ReportFigures, ReportNote, ReportedValue } from '@tw/model';
import { currentLocale, type Translate } from '@tw/ui-shell';
import { cellText, differenceFigure, valueFigure } from './compare-format';

type Period = ProductionReport['settings']['period'];

/** A mean is shown with one decimal more than the values it is of. */
export const meanDecimals = (decimals: number | null) => (decimals === null ? null : decimals + 1);

/** A number that no fixed number of decimals suits, as it is very large or very small. */
function general(v: number, signDisplay: 'auto' | 'exceptZero'): string {
  const notation = v === 0 ? 'standard' : 'scientific';
  return new Intl.NumberFormat(currentLocale().formats, { notation, maximumSignificantDigits: 6, signDisplay }).format(
    v,
  );
}

export function reportFigure(v: number | null, decimals: number | null): string {
  return v === null || decimals !== null ? valueFigure(v, decimals ?? 0) : general(v, 'auto');
}

/** A change from the day before, with its sign. */
export function changeFigure(change: number | null, before: number | null, decimals: number | null): string {
  return change === null || decimals !== null
    ? differenceFigure(change, before, decimals ?? 0)
    : general(change, 'exceptZero');
}

export const withUnit = (name: string, unit: string | null) => (unit === null ? name : `${name} [${unit}]`);

export function reportTitle(r: ProductionReport, t: Translate): string {
  const of = { dataset: r.name, of: r.settings.of };
  return r.settings.period === 'day'
    ? t('{dataset}: daily report, {of}', of)
    : t('{dataset}: monthly report, {of}', of);
}

/** How a value adds up over the series and the days; `amount` for what a rate comes to as an amount. */
export function basisText(v: ReportedValue, series: boolean, amount: boolean, t: Translate): string {
  if (amount) {
    return series
      ? t("The rate over each day's hours, added up over the series and the days.")
      : t("The rate over each day's hours, added up over the days.");
  }
  if (v.as === 'last') {
    if (!series) return t("The last day's value.");
    return v.adds
      ? t("Added up over the series; over the days, the last day's.")
      : t("The mean over the series; over the days, the last day's.");
  }
  if (v.as === 'mean') return series ? t('The mean over the series and the days.') : t('The mean over the days.');
  if (v.amountUnit !== null) {
    return series ? t('Added up over the series; the mean over the days.') : t('The mean over the days.');
  }
  return series ? t('Added up over the series and the days.') : t('Added up over the days.');
}

/** A row of the table over all the series: a value, or the amounts of a rate. */
export interface TotalsRow {
  name: string;
  unit: string | null;
  basis: string;
  /** Its figures under `totalsHeads`, written out. */
  figures: string[];
  reporting: number;
}

export function totalsHeads(period: Period, t: Translate): string[] {
  return period === 'day'
    ? [t('Day'), t('Day before'), t('Change'), t('Month to date')]
    : [t('Total'), t('Mean per day'), t('Last day')];
}

export function totalsRows(r: ProductionReport, t: Translate): TotalsRow[] {
  const series = r.seriesColumns.length > 0;
  return r.values.flatMap((v, i) => {
    const f = r.all[i];
    if (f === undefined) return [];
    const mean = meanDecimals(v.decimals);
    const row = (amount: boolean): TotalsRow => {
      const on = amount ? (f.amount ?? { day: null, before: null, change: null }) : f;
      // A rate comes to a mean over the days, and its amount to a total.
      const total = v.amountUnit !== null && !amount ? null : f.total;
      const decimals = amount ? v.amountDecimals : v.adds ? v.decimals : mean;
      return {
        name: v.name,
        unit: amount ? v.amountUnit : v.unit,
        basis: basisText(v, series, amount, t),
        figures:
          r.settings.period === 'day'
            ? [
                reportFigure(on.day, decimals),
                reportFigure(on.before, decimals),
                changeFigure(on.change, on.before, decimals),
                total === null ? reportFigure(amount ? null : f.mean, mean) : reportFigure(total, decimals),
              ]
            : [
                reportFigure(total, decimals),
                reportFigure(amount ? null : f.mean, mean),
                reportFigure(on.day, decimals),
              ],
        reporting: f.reporting,
      };
    };
    return v.amountUnit === null ? [row(false)] : [row(false), row(true)];
  });
}

/** The columns a value has in the table of the series; a rate's total is in the unit of its amounts. */
export function seriesHeads(v: ReportedValue, period: Period, t: Translate): string[] {
  const summed = (text: string) => withUnit(text, v.amountUnit);
  if (period === 'day') {
    return [t('Day'), t('Change'), ...(v.as === 'last' ? [] : [summed(t('Month to date'))])];
  }
  if (v.as === 'last') return [t('Last day')];
  return v.as === 'mean' ? [t('Mean per day')] : [summed(t('Total')), t('Mean per day')];
}

/** What a series came to of a value, under `seriesHeads`. */
export function seriesFigures(v: ReportedValue, f: ReportFigures, period: Period): string[] {
  const total = reportFigure(f.total, v.amountUnit === null ? v.decimals : v.amountDecimals);
  const mean = reportFigure(f.mean, meanDecimals(v.decimals));
  if (period === 'day') {
    const day = [reportFigure(f.day, v.decimals), changeFigure(f.change, f.before, v.decimals)];
    return v.as === 'last' ? day : [...day, v.as === 'mean' ? mean : total];
  }
  if (v.as === 'last') return [reportFigure(f.day, v.decimals)];
  return v.as === 'mean' ? [mean] : [total, mean];
}

/** The columns a value has in the table of the days: it, and the amount of a rate. */
export function dayHeads(v: ReportedValue, t: Translate): string[] {
  const value = withUnit(v.name, v.unit);
  if (v.amountUnit === null) return [value];
  return [value, t('{value}, amount [{unit}]', { value: v.name, unit: v.amountUnit })];
}

export function dayFigures(v: ReportedValue, on: { value: number | null; amount: number | null }): string[] {
  const value = reportFigure(on.value, v.adds ? v.decimals : meanDecimals(v.decimals));
  return v.amountUnit === null ? [value] : [value, reportFigure(on.amount, v.amountDecimals)];
}

/** The value of a column that names a series; nothing is written as 'none'. */
export function seriesCell(v: CellValue, t: Translate): string {
  return v === null ? t('none') : cellText(v);
}

/** The day or the days a note is of. */
export function noteDays(n: Pick<ReportNote, 'from' | 'to' | 'days'>, t: Translate): string {
  return n.days === 1
    ? n.from
    : t('{from} to {to} ({count, plural, one {# day} other {# days}})', { from: n.from, to: n.to, count: n.days });
}
