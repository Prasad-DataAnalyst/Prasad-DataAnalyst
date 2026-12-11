import { describe, expect, it } from 'vitest';
import {
  dayNumber,
  investigationProblem,
  investigationTriggers,
  periodHours,
  putInvestigation,
  reconciliationProblem,
  recordedInvestigation,
  recordedReconciliation,
  type Investigation,
  type ReconciliationSettings,
  type ReconciliationSite,
} from './reconciliation';

const OK: ReconciliationSettings = {
  from: '2026-01-01',
  to: '2026-12-31',
  inventoryUncertainty: 30,
  iterations: 5000,
  seed: 1,
};

const problem = (v: unknown) => reconciliationProblem(v)?.text ?? null;
const withMember = (k: string, v: unknown) => problem({ ...OK, [k]: v });

describe('reconciliation settings', () => {
  it('are checked in the order and words of the native engine', () => {
    expect(problem(OK)).toBeNull();
    expect(problem([])).toBe('the settings are not an object');
    expect(problem({ from: '2026-01-01' })).toBe('the settings have no to, inventoryUncertainty, iterations, seed');
    expect(problem({ ...OK, zeta: 1, Alpha: 1 })).toBe('the settings have the unknown member Alpha, zeta');
    expect(withMember('from', '2026-02-30')).toBe('the first day of the period is not a date as YYYY-MM-DD');
    expect(withMember('to', '31/12/2026')).toBe('the last day of the period is not a date as YYYY-MM-DD');
    expect(withMember('to', '2025-12-31')).toBe('the period ends before it starts');
    expect(withMember('to', '2036-01-09')).toBe('the period is longer than 3660 days');
    expect(withMember('to', '2036-01-08')).toBeNull();
    expect(withMember('inventoryUncertainty', 0)).toBe(
      "the inventory's uncertainty is not a number greater than 0 and at most 1000",
    );
    expect(withMember('inventoryUncertainty', 1000)).toBeNull();
    expect(withMember('iterations', 99)).toBe('the number of draws is not a whole number from 100 to 100000');
    expect(withMember('iterations', 100_001)).toBe('the number of draws is not a whole number from 100 to 100000');
    expect(withMember('seed', 1.5)).toBe('the seed is not a whole number from 0 to 4294967295');
    expect(withMember('seed', 4_294_967_295)).toBeNull();
  });

  it('count days as the native engine does, the years 0 to 99 included', () => {
    expect(dayNumber('1970-01-02')).toBe(1);
    expect(dayNumber('2024-02-29')).toBe(19782);
    expect(dayNumber('2023-02-29')).toBeNull();
    expect(dayNumber('0050-01-01')).toBe(-701_265);
    expect(dayNumber(20260101)).toBeNull();
    expect(periodHours(OK)).toBe(8760);
    expect(periodHours({ from: '2024-01-01', to: '2024-12-31' })).toBe(8784);
    expect(periodHours({ from: '2026-03-01', to: '2026-03-01' })).toBe(24);
  });

  it('are recorded in member order', () => {
    const shuffled = { seed: 1, iterations: 5000, to: '2026-12-31', inventoryUncertainty: 30, from: '2026-01-01' };
    expect(Object.keys(recordedReconciliation(shuffled))).toEqual([
      'from',
      'to',
      'inventoryUncertainty',
      'iterations',
      'seed',
    ]);
  });
});

describe('investigations (FR-MET-09, decision D-37)', () => {
  const OK_INVESTIGATION = {
    site: ' North ',
    cause: 'missing-source',
    explanation: ' A vent. ',
    adjustment: 2.5,
    uncertainty: 30,
  };
  const check = (v: unknown) => investigationProblem(v)?.text ?? null;
  const withValue = (k: string, v: unknown) => check({ ...OK_INVESTIGATION, [k]: v });

  it('are checked in the order and words of the native engine', () => {
    // reconcile.rs investigations_are_checked_in_the_order_and_words_of_the_typescript_engine.
    expect(check(OK_INVESTIGATION)).toBeNull();
    expect(check(null)).toBe('the investigation is not an object');
    expect(check({ site: 'A' })).toBe('the investigation has no cause, explanation, adjustment, uncertainty');
    expect(check({ ...OK_INVESTIGATION, zeta: 1, Alpha: 1 })).toBe(
      'the investigation has the unknown member Alpha, zeta',
    );
    expect(withValue('site', 3)).toBe('the site is not text');
    expect(withValue('site', ' \u3000')).toBe('the investigation names no site');
    expect(withValue('site', '\u{1F600}'.repeat(101))).toBe("the site's name is longer than 200 characters");
    expect(withValue('site', '\u{1F600}'.repeat(100))).toBeNull();
    expect(withValue('cause', 'leak')).toBe(
      'the cause is not one of missing-source, inventory-rate, intermittent, measurement, attribution and other',
    );
    expect(withValue('explanation', null)).toBe('the explanation is not text');
    expect(withValue('explanation', '\uFEFF ')).toBe('the investigation has no explanation');
    expect(withValue('explanation', 'x'.repeat(1001))).toBe('the explanation is longer than 1000 characters');
    expect(withValue('adjustment', -1_000_000_001)).toBe(
      'the adjustment is not a number of kg/h from -1000000000 to 1000000000',
    );
    expect(withValue('adjustment', Number.NaN)).toBe(
      'the adjustment is not a number of kg/h from -1000000000 to 1000000000',
    );
    expect(withValue('uncertainty', 0)).toBe(
      "the adjustment's uncertainty is not a percentage greater than 0 and at most 1000",
    );
    expect(withValue('adjustment', -0)).toBe('an adjustment of 0 has no uncertainty');
    expect(check({ ...OK_INVESTIGATION, adjustment: -0, uncertainty: null })).toBeNull();
  });

  it('are recorded in member order, their texts trimmed and no adjustment of -0', () => {
    const recorded = recordedInvestigation({ ...OK_INVESTIGATION, adjustment: -0, uncertainty: null } as Investigation);
    expect(Object.keys(recorded)).toEqual(['site', 'cause', 'explanation', 'adjustment', 'uncertainty']);
    expect(recorded.site).toBe('North');
    expect(recorded.explanation).toBe('A vent.');
    expect(Object.is(recorded.adjustment, 0)).toBe(true);
  });

  it("are kept one per site, in the order of the sites' UTF-16 code units", () => {
    const of = (site: string) => ({ ...(OK_INVESTIGATION as Investigation), site });
    let list = putInvestigation([of('b'), of('\u{1F600}')], '\uFF41', of('\uFF41'));
    list = putInvestigation(list, 'b', null);
    // A character outside the Basic Multilingual Plane starts with a surrogate, 0xD83D, so it
    // comes before U+FF41, unlike in code point order.
    expect(list.map((i) => i.site)).toEqual(['\u{1F600}', '\uFF41']);
    expect(putInvestigation(list, '\uFF41', { ...of('\uFF41'), cause: 'other' })[1]?.cause).toBe('other');
  });

  it('are called for by a gap outside zero, a site measured but not in the inventory, or screening', () => {
    const base = {
      site: 'A',
      status: 'compared',
      agreement: 'agree',
      measurements: 2,
      nonDetects: 0,
      screening: 0,
    } as unknown as ReconciliationSite;
    const site = (p: Partial<ReconciliationSite>) => ({ ...base, ...p });
    expect(investigationTriggers(base)).toEqual([]);
    expect(investigationTriggers(site({ agreement: 'higher', screening: 1 }))).toEqual([
      'measured-higher',
      'screening',
    ]);
    expect(investigationTriggers(site({ agreement: 'lower' }))).toEqual(['measured-lower']);
    expect(investigationTriggers(site({ status: 'not-in-inventory', agreement: null }))).toEqual(['not-in-inventory']);
    // Only non-detects: nothing was found to explain.
    expect(investigationTriggers(site({ status: 'not-in-inventory', agreement: null, nonDetects: 2 }))).toEqual([]);
    expect(investigationTriggers(site({ status: 'screening-only', agreement: null, screening: 3 }))).toEqual([
      'screening',
    ]);
  });
});
