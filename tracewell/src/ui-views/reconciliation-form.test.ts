import { describe, expect, it } from 'vitest';
import { reconciliationProblem, type ReconciliationSettings } from '@tw/model';
import {
  DEFAULT_INVENTORY_UNCERTAINTY,
  DEFAULT_ITERATIONS,
  DEFAULT_SEED,
  reconciliationFields,
  sameSettings,
  settingsFromFields,
} from './reconciliation-form';

const SETTINGS: ReconciliationSettings = {
  from: '2025-04-01',
  to: '2026-03-31',
  inventoryUncertainty: 42.5,
  iterations: 2000,
  seed: 7,
};

describe('the reconciliation settings form', () => {
  it('turns settings into fields and back unchanged', () => {
    const f = reconciliationFields(SETTINGS, '2026-12-09');
    expect(f).toEqual({
      from: '2025-04-01',
      to: '2026-03-31',
      inventoryUncertainty: '42.5',
      iterations: '2000',
      seed: '7',
    });
    expect(settingsFromFields(f)).toEqual(SETTINGS);
    expect(sameSettings(settingsFromFields(f), SETTINGS)).toBe(true);
  });

  it('starts a project without settings from the last whole calendar year, with settings the engines accept', () => {
    const f = reconciliationFields(null, '2026-12-09');
    expect(f).toEqual({
      from: '2025-01-01',
      to: '2025-12-31',
      inventoryUncertainty: String(DEFAULT_INVENTORY_UNCERTAINTY),
      iterations: String(DEFAULT_ITERATIONS),
      seed: String(DEFAULT_SEED),
    });
    expect(reconciliationProblem(settingsFromFields(f))).toBeNull();
    expect(reconciliationFields(null, '0001-06-30').from).toBe('0000-01-01');
  });

  it('sends what cannot be read as a number as it was typed, for the engine to explain', () => {
    const f = {
      ...reconciliationFields(SETTINGS, '2026-12-09'),
      inventoryUncertainty: ' ',
      iterations: 'many',
      seed: ' 12 ',
    };
    const s = settingsFromFields(f);
    expect(s.inventoryUncertainty).toBe('');
    expect(s.iterations).toBe('many');
    expect(s.seed).toBe(12);
    expect(reconciliationProblem(s)).not.toBeNull();
  });

  it('tells changed settings from the same ones, and any from none', () => {
    expect(sameSettings(SETTINGS, null)).toBe(false);
    for (const change of [
      { from: '2025-04-02' },
      { to: '2026-03-30' },
      { inventoryUncertainty: 42 },
      { iterations: 2001 },
      { seed: 8 },
    ]) {
      expect(sameSettings({ ...SETTINGS, ...change }, SETTINGS)).toBe(false);
    }
  });
});
