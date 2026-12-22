import { describe, expect, it } from 'vitest';
import type { Estimate, ReconciliationSite } from '@tw/model';
import { chartScales, chartSites, position } from './reconcile-chart';

const e = (value: number, low = value, high = value): Estimate => ({ value, low, high });

function site(name: string, inventory: Estimate | null, measured: Estimate | null): ReconciliationSite {
  const compared = inventory !== null && measured !== null;
  const gap = compared
    ? e(measured.value - inventory.value, measured.low - inventory.high, measured.high - inventory.low)
    : null;
  return {
    site: name,
    status: compared ? 'compared' : inventory !== null ? 'not-measured' : 'not-in-inventory',
    inventory,
    measured,
    gap,
    ratio: null,
    agreement: gap === null ? null : gap.low > 0 ? 'higher' : gap.high < 0 ? 'lower' : 'agree',
    sources: 1,
    visits: measured === null ? 0 : 1,
    measurements: measured === null ? 0 : 1,
    nonDetects: 0,
    operatingHours: null,
    unknownHours: null,
    operatingFraction: 1,
    sensitivity: null,
    screening: 0,
    adjusted: null,
  };
}

describe('the gap chart', () => {
  it('shows the compared sites only, ranked from the gap most above zero to the one most below', () => {
    const sites = [
      site('A', e(3), e(1)),
      site('B', e(1), null),
      site('C', e(0.2), e(20)),
      site('D', null, e(5)),
      site('E', e(0.5), e(0.6)),
    ];
    const { shown, compared } = chartSites(sites);
    expect(compared).toBe(3);
    expect(shown.map((s) => s.site)).toEqual(['C', 'E', 'A']);
  });

  it('keeps the largest gaps either way when there are too many sites, and ties in name order', () => {
    const sites = [
      site('small', e(1), e(1.1)),
      site('under', e(10), e(1)),
      site('over', e(1), e(8)),
      site('tie b', e(1), e(3)),
      site('tie a', e(1), e(3)),
    ];
    expect(chartSites(sites, 3).shown.map((s) => s.site)).toEqual(['over', 'tie a', 'under']);
    expect(chartSites(sites, 3).compared).toBe(5);
  });

  it('scales rates from zero to the highest range, and gaps over every range and zero', () => {
    const { shown } = chartSites([site('A', e(3, 2, 4), e(1, 0.5, 7.5)), site('B', e(2, 1.5, 2.5), e(2.2, 1, 3))]);
    const { rates, gaps } = chartScales(shown);
    expect(rates.domain[0]).toBe(0);
    expect(rates.domain[1]).toBeGreaterThanOrEqual(7.5);
    // A's gap runs from 0.5 − 4 to 7.5 − 2; B's from 1 − 2.5 to 3 − 1.5.
    expect(gaps.domain[0]).toBeLessThanOrEqual(-3.5);
    expect(gaps.domain[1]).toBeGreaterThanOrEqual(5.5);
    expect(gaps.ticks).toContain(0);
    // Gaps all above zero still start the scale at zero.
    const above = chartScales(chartSites([site('A', e(1), e(5, 4, 6))]).shown);
    expect(above.gaps.domain[0]).toBe(0);
    // Rates all zero start at zero too, and a gap of zero is drawn in the middle of its scale.
    const zero = chartScales(chartSites([site('A', e(0), e(0))]).shown);
    expect(zero.rates.domain).toEqual([0, 1]);
    expect(position(0, zero.gaps.domain)).toBe(50);
  });

  it('places a value as a share of its scale, kept within it', () => {
    expect(position(5, [0, 10])).toBe(50);
    expect(position(-5, [-10, 10])).toBe(25);
    expect(position(12, [0, 10])).toBe(100);
    expect(position(-1, [0, 10])).toBe(0);
    expect(position(1, [0, 0])).toBe(0);
    expect(position(Number.NaN, [0, 10])).toBe(0);
  });
});
