/**
 * The reconciliation's arithmetic (FR-MET-04 to FR-MET-07, SAD decision D-36): values worked out
 * by hand, ranges that behave as their spreads say, and the same bits for the same inputs. The
 * conformance tests hold the native engine to the same numbers.
 */
import { describe, expect, it } from 'vitest';
import type { ReconciliationSettings } from '@tw/model';
import { Reconciler, type MeasuredRate, type SiteRows } from './reconcile';
import { spreadOf } from './montecarlo';

const SETTINGS: ReconciliationSettings = {
  from: '2026-01-01',
  to: '2026-12-31',
  inventoryUncertainty: 30,
  iterations: 10_000,
  seed: 1,
};
const YEAR = 8760;
const NONE = spreadOf(0);

const detection = (rate: number, u = 0): MeasuredRate => ({ detected: true, rate, spread: spreadOf(u) });
const nonDetect = (threshold: number): MeasuredRate => ({ detected: false, rate: threshold, spread: NONE });

function site(p: Partial<SiteRows> & { name: string }): SiteRows {
  return { inventory: [], visits: [], operatingHours: null, screening: 0, ...p };
}

function run(sites: SiteRows[], settings = SETTINGS, hours = YEAR) {
  const r = new Reconciler(settings, hours);
  for (const s of sites) r.add(s);
  return r.finish();
}

describe('the reconciliation arithmetic', () => {
  it('adds the inventory, averages the visits and sums each visit by source, with no spread exactly', () => {
    const { sites, totals } = run([
      site({
        name: 'North',
        inventory: [
          { rate: 1, spread: NONE },
          { rate: 2, spread: NONE },
        ],
        // A visit of two sources, one measured twice, and a visit of one.
        visits: [[[detection(1), detection(3)], [detection(2)]], [[detection(2)]]],
      }),
    ]);
    const north = sites[0];
    expect(north).toMatchObject({
      site: 'North',
      status: 'compared',
      inventory: { value: 3, low: 3, high: 3 },
      measured: { value: 3, low: 2, high: 4 },
      sources: 2,
      visits: 2,
      measurements: 4,
      nonDetects: 0,
      operatingFraction: 1,
    });
    // The bootstrap draws two visits of 4 or 2 kg/h: a mean of 2, 3 or 4.
    expect(north?.gap?.value).toBe(0);
    expect(north?.agreement).toBe('agree');
    expect(north?.ratio?.value).toBe(1);
    expect(totals).toMatchObject({ sites: 1, inventory: { value: 3 }, measured: { value: 3 }, agreement: 'agree' });
  });

  it('puts a non-detect below its threshold, never at zero, and shows the value at zero and at the threshold', () => {
    const { sites } = run([site({ name: 'South', visits: [[[nonDetect(2)]]] })]);
    const south = sites[0];
    expect(south?.status).toBe('not-in-inventory');
    expect(south?.measured?.value).toBe(1);
    expect(south?.sensitivity).toEqual({ nonDetectsAtZero: 0, nonDetectsAtThreshold: 2, operatingAllPeriod: null });
    // Uniform draws between zero and the threshold.
    expect(south?.measured?.low).toBeGreaterThan(0.03);
    expect(south?.measured?.low).toBeLessThan(0.07);
    expect(south?.measured?.high).toBeGreaterThan(1.93);
    expect(south?.measured?.high).toBeLessThan(1.97);
    expect(south?.nonDetects).toBe(1);
  });

  it('scales measurements by the share of the period a site operated, at most all of it', () => {
    const half = run([site({ name: 'A', visits: [[[detection(4)]]], operatingHours: YEAR / 2 })]).sites[0];
    expect(half?.measured).toEqual({ value: 2, low: 2, high: 2 });
    expect(half?.operatingFraction).toBe(0.5);
    expect(half?.sensitivity?.operatingAllPeriod).toBe(4);
    const over = run([site({ name: 'A', visits: [[[detection(4)]]], operatingHours: YEAR * 2 })]).sites[0];
    expect(over?.operatingFraction).toBe(1);
    expect(over?.measured?.value).toBe(4);
  });

  it('gives an inventory row of ±30% a 95% range of about ±30%, as its lognormal spread says', () => {
    const { sites } = run([site({ name: 'A', inventory: [{ rate: 10, spread: spreadOf(30) }] })]);
    const a = sites[0];
    expect(a?.status).toBe('not-measured');
    // exp(±1.96σ − σ²/2) with σ² = ln(1 + 0.153²): 7.34 and 13.32.
    expect(a?.inventory?.low).toBeGreaterThan(7.1);
    expect(a?.inventory?.low).toBeLessThan(7.6);
    expect(a?.inventory?.high).toBeGreaterThan(13.0);
    expect(a?.inventory?.high).toBeLessThan(13.6);
  });

  it('flags a gap whose range lies above or below zero, and adds only the compared sites to the totals', () => {
    const { sites, totals } = run([
      site({ name: 'High', inventory: [{ rate: 1, spread: spreadOf(10) }], visits: [[[detection(5, 10)]]] }),
      site({ name: 'Low', inventory: [{ rate: 5, spread: spreadOf(10) }], visits: [[[detection(1, 10)]]] }),
      site({ name: 'Inventory only', inventory: [{ rate: 100, spread: NONE }] }),
      site({ name: 'Screened', screening: 2 }),
    ]);
    expect(sites.map((s) => [s.site, s.status, s.agreement])).toEqual([
      ['High', 'compared', 'higher'],
      ['Low', 'compared', 'lower'],
      ['Inventory only', 'not-measured', null],
      ['Screened', 'screening-only', null],
    ]);
    expect(totals?.sites).toBe(2);
    expect(totals?.inventory.value).toBe(6);
    expect(totals?.measured.value).toBe(6);
    expect(totals?.gap.value).toBe(0);
    expect(totals?.sensitivity.operatingAllPeriod).toBeNull();
    expect(sites[3]?.screening).toBe(2);
  });

  it('gives no ratio for an inventory of zero, and no totals when no site is compared', () => {
    const zero = run([site({ name: 'Z', inventory: [{ rate: 0, spread: spreadOf(30) }], visits: [[[detection(1)]]] })]);
    expect(zero.sites[0]?.ratio).toBeNull();
    expect(zero.totals?.ratio).toBeNull();
    expect(zero.totals?.agreement).toBe('higher');
    expect(run([site({ name: 'A', inventory: [{ rate: 1, spread: NONE }] })]).totals).toBeNull();
  });

  it('draws the same bits for the same settings and rows, whatever the other sites, and other ranges for another seed', () => {
    const rows = () => [
      site({
        name: 'North',
        inventory: [
          { rate: 0.8, spread: spreadOf(25) },
          { rate: 2.5, spread: spreadOf(40) },
        ],
        visits: [[[detection(1.1, 87), nonDetect(3)]], [[detection(4, 87)], [detection(0.7, 87)]]],
        operatingHours: 4380,
      }),
    ];
    const a = run(rows());
    expect(run(rows())).toEqual(a);
    // A site's draws come from its own streams, so the sites before it change nothing of it.
    const others = [
      site({ name: 'Alpha', inventory: [{ rate: 5, spread: spreadOf(30) }], visits: [[[detection(2, 50)]]] }),
      ...rows(),
    ];
    expect(run(others).sites[1]).toEqual(a.sites[0]);
    const b = run(rows(), { ...SETTINGS, seed: 2 });
    expect(b.sites[0]?.measured?.value).toBe(a.sites[0]?.measured?.value);
    expect(b.sites[0]?.measured?.low).not.toBe(a.sites[0]?.measured?.low);
  });
});
