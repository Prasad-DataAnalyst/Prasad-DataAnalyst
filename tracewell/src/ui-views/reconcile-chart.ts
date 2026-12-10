/**
 * The reconciliation's gap chart (FR-MET-08, SAD decision D-36): which compared sites it shows, in
 * which order, and its two scales. The view draws it; these choices are kept apart to be tested.
 */
import type { Estimate, ReconciliationSite } from '@tw/model';
import { numberTicks, type NumberTicks } from './chart-scale';

/** The most sites the chart shows; the sites' table lists them all. */
export const CHART_SITES = 30;

/** A compared site with its three results, as the chart draws it. */
export interface ChartSite {
  site: string;
  inventory: Estimate;
  measured: Estimate;
  gap: Estimate;
  agreement: NonNullable<ReconciliationSite['agreement']>;
}

const byName = (a: ChartSite, b: ChartSite) => (a.site < b.site ? -1 : a.site > b.site ? 1 : 0);

/**
 * The compared sites with the largest gaps either way, at most `max`, ranked from the gap most
 * above zero to the one most below, so the sites whose measurements most exceed their inventory
 * come first. Ties keep the sites' order.
 */
export function chartSites(
  sites: readonly ReconciliationSite[],
  max = CHART_SITES,
): { shown: ChartSite[]; compared: number } {
  const compared: ChartSite[] = [];
  for (const s of sites) {
    if (s.inventory === null || s.measured === null || s.gap === null || s.agreement === null) continue;
    compared.push({ site: s.site, inventory: s.inventory, measured: s.measured, gap: s.gap, agreement: s.agreement });
  }
  const shown = [...compared]
    .sort((a, b) => Math.abs(b.gap.value) - Math.abs(a.gap.value) || byName(a, b))
    .slice(0, max)
    .sort((a, b) => b.gap.value - a.gap.value || byName(a, b));
  return { shown, compared: compared.length };
}

/**
 * The chart's two scales: rates from zero to the highest end of a range shown, and gaps over every
 * range shown and zero, so the zero line is always drawn. Rates that are all zero still start the
 * scale at zero.
 */
export function chartScales(shown: readonly ChartSite[]): { rates: NumberTicks; gaps: NumberTicks } {
  let high = 0;
  let gapLow = 0;
  let gapHigh = 0;
  for (const s of shown) {
    high = Math.max(high, s.inventory.high, s.measured.high, s.inventory.value, s.measured.value);
    gapLow = Math.min(gapLow, s.gap.low, s.gap.value);
    gapHigh = Math.max(gapHigh, s.gap.high, s.gap.value);
  }
  return { rates: numberTicks(0, high > 0 ? high : 1, 4), gaps: numberTicks(gapLow, gapHigh, 4) };
}

/** Where a value falls on a scale, as a percentage of its width, kept within it. */
export function position(v: number, domain: readonly [number, number]): number {
  const [lo, hi] = domain;
  if (!(hi > lo) || !Number.isFinite(v)) return 0;
  return Math.min(100, Math.max(0, ((v - lo) / (hi - lo)) * 100));
}
