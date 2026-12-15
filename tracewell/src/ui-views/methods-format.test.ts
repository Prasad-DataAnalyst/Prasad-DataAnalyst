import { describe, expect, it } from 'vitest';
import type { DatasetCase, FunctionCase } from '@tw/model';
import { t } from '@tw/ui-shell';
import { caseInput, caseTolerance, expectedLines, toleranceText } from './methods-format';

const fn: FunctionCase = {
  title: 'Distances',
  source: 'Reference',
  kind: 'function',
  function: 'tangent_plane',
  input: { longitude0: 0, latitude0: 57, longitude: 0.0026958868578599885, latitude: 57.00103010213417 },
  expect: { distance: 200, bearing: 55 },
  tolerance: { distance: 0.01, bearing: 0.002 },
};

const dataset: DatasetCase = {
  title: 'Pressure',
  source: 'NIST',
  kind: 'dataset',
  csv: ['p (psia)', '1'],
  steps: [{ kind: 'convert_unit', column: 'p', toUnit: 'kPa', mode: 'replace' }],
  expect: [
    { column: 'p', unit: 'kPa', values: [6.894757293168361, null] },
    { column: 'Period', values: [{ date: '2026-01-05' }, true] },
    { column: 'q', unit: null, values: [0.5] },
    { rule: 'TW-TIME-003', rows: [6] },
    { rule: 'TW-TIME-006', column: 'b', rows: [] },
  ],
  tolerance: 1e-9,
};

describe('methods-format', () => {
  it('writes every figure in full, as the register states it', () => {
    expect(expectedLines(fn, t)).toEqual(['distance = 200', 'bearing = 55']);
    expect(expectedLines({ ...fn, expect: { draws: [-0.5258252345845509, 1e-12] } }, t)).toEqual([
      'draws = -0.5258252345845509, 1e-12',
    ]);
    expect(expectedLines(dataset, t)).toEqual([
      'p in kPa: 6.894757293168361, empty',
      'Period: 2026-01-05, true',
      'q, with no unit: 0.5',
      'Rows TW-TIME-003 flags: 6',
      'Rows TW-TIME-006 flags in b: none',
    ]);
  });

  it('states the refusal of a case that expects one, with no tolerance', () => {
    const refused: DatasetCase = {
      title: 'Gauge',
      source: 'Rule',
      kind: 'dataset',
      csv: ['p (psig)', '1'],
      steps: [],
      refusal: 'UNIT_GAUGE_ABSOLUTE',
    };
    expect(expectedLines(refused, t)).toEqual(['Refused with UNIT_GAUGE_ABSOLUTE']);
    expect(caseTolerance(refused, t)).toBeNull();
  });

  it('writes tolerances as figures, not rounded', () => {
    expect(toleranceText(0, t)).toBe('exactly');
    expect(toleranceText(1e-9, t)).toBe('within ±1e-9');
    expect(toleranceText(0.5, t)).toBe('within ±0.5');
    expect(caseTolerance(fn, t)).toBe('distance within ±0.01; bearing within ±0.002');
    expect(toleranceText({ x: 0 }, t)).toBe('x exactly');
  });

  it('gives what a case puts in', () => {
    expect(JSON.parse(caseInput(fn))).toEqual(fn.input);
    expect(caseInput(dataset).split('\n')).toEqual([
      'p (psia)',
      '1',
      '',
      '{"kind":"convert_unit","column":"p","toUnit":"kPa","mode":"replace"}',
    ]);
    expect(caseInput({ ...dataset, steps: [] })).toBe('p (psia)\n1');
  });
});
