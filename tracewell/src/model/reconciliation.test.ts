import { describe, expect, it } from 'vitest';
import {
  dayNumber,
  periodHours,
  reconciliationProblem,
  recordedReconciliation,
  type ReconciliationSettings,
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
