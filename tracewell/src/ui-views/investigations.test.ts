import { describe, expect, it } from 'vitest';
import type { Estimate, Investigation, Reconciliation, ReconciliationSite } from '@tw/model';
import { investigationLines } from './investigations';

const e = (value: number, low = value, high = value): Estimate => ({ value, low, high });

function site(name: string, over: Partial<ReconciliationSite>): ReconciliationSite {
  return {
    site: name,
    status: 'compared',
    inventory: e(1),
    measured: e(1),
    gap: e(0, -0.5, 0.5),
    ratio: e(1),
    agreement: 'agree',
    sources: 1,
    visits: 1,
    measurements: 1,
    nonDetects: 0,
    operatingHours: null,
    unknownHours: null,
    operatingFraction: 1,
    sensitivity: null,
    screening: 0,
    adjusted: null,
    ...over,
  };
}

function reconciliation(sites: ReconciliationSite[]): Reconciliation {
  return {
    settings: { from: '2026-01-01', to: '2026-12-31', inventoryUncertainty: 30, iterations: 100, seed: 1 },
    periodHours: 8760,
    draws: 100,
    sites,
    totals: null,
    adjustedTotals: null,
    datasets: [],
    attribution: null,
    coverage: { packs: [], checks: [] },
  };
}

const found = (s: string): Investigation => ({
  site: s,
  cause: 'other',
  explanation: `What was found at ${s}.`,
  adjustment: 0,
  uncertainty: null,
});

describe('the investigations table', () => {
  it('lists the sites that call for an investigation or have one, then the investigations of sites not listed', () => {
    const r = reconciliation([
      site('Agrees', {}),
      site('Higher', { agreement: 'higher', gap: e(2, 1, 3) }),
      site('Lower', { agreement: 'lower', gap: e(-2, -3, -1) }),
      site('Not in inventory', { status: 'not-in-inventory', inventory: null, gap: null, agreement: null }),
      site('Non-detects only', {
        status: 'not-in-inventory',
        inventory: null,
        gap: null,
        agreement: null,
        measurements: 2,
        nonDetects: 2,
      }),
      site('Screened', {
        status: 'screening-only',
        inventory: null,
        measured: null,
        gap: null,
        agreement: null,
        screening: 3,
      }),
      site('Explained, agrees', {}),
    ]);
    const { lines, called, explained } = investigationLines(r, [
      found('Elsewhere'),
      found('Explained, agrees'),
      found('Higher'),
    ]);
    expect(lines.map((l) => [l.site, l.triggers, l.investigation?.site ?? null, l.result?.site ?? null])).toEqual([
      ['Higher', ['measured-higher'], 'Higher', 'Higher'],
      ['Lower', ['measured-lower'], null, 'Lower'],
      ['Not in inventory', ['not-in-inventory'], null, 'Not in inventory'],
      ['Screened', ['screening'], null, 'Screened'],
      ['Explained, agrees', [], 'Explained, agrees', 'Explained, agrees'],
      ['Elsewhere', [], 'Elsewhere', null],
    ]);
    expect(called).toBe(4);
    expect(explained).toBe(1);
  });

  it('lists nothing when no site calls for one and none is recorded', () => {
    expect(investigationLines(reconciliation([site('A', {})]), [])).toEqual({ lines: [], called: 0, explained: 0 });
  });
});
