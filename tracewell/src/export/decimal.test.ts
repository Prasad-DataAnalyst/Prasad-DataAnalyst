import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { decimalText } from './decimal';

/** The same cases as canonical.rs decimal_text's test, so both engines are held to the same text. */
const DECIMAL_CASES: [number, number, string][] = [
  [0, 3, '0.000'],
  [-0, 3, '0.000'],
  [1, 3, '1.000'],
  [1.2345, 3, '1.235'],
  [1.2344, 3, '1.234'],
  [0.0005, 3, '0.001'],
  [0.00049, 3, '0.000'],
  [-0.0004, 3, '0.000'],
  [-0.0005, 3, '-0.001'],
  [999.9995, 3, '1000.000'],
  [9.9995, 3, '10.000'],
  [1e-7, 3, '0.000'],
  [5e-7, 6, '0.000001'],
  [4.9e-7, 6, '0.000000'],
  [1.5e21, 3, '1500000000000000000000.000'],
  [123456.789, 0, '123457'],
  [0.5, 0, '1'],
  [0.4, 0, '0'],
  [-2.5, 0, '-3'],
  [12.3, 3, '12.300'],
  [0.1 + 0.2, 3, '0.300'],
  [8760, 1, '8760.0'],
  [-1234.5678, 2, '-1234.57'],
  [0.095, 2, '0.10'],
  [2.675, 2, '2.68'],
  [1.0005, 3, '1.001'],
  [9.995, 2, '10.00'],
  [0.000123456, 5, '0.00012'],
  [0.000125, 5, '0.00013'],
];

describe('decimalText', () => {
  it.each(DECIMAL_CASES)('writes %s with %i places as %s', (x, places, text) => {
    expect(decimalText(x, places)).toBe(text);
  });

  it('agrees with toFixed wherever the double lies away from a tie', () => {
    fc.assert(
      fc.property(fc.double({ min: -1e9, max: 1e9, noNaN: true }), fc.integer({ min: 0, max: 6 }), (x, places) => {
        const scaled = Math.abs(x) * 10 ** places;
        const frac = scaled - Math.floor(scaled);
        // Close to a tie, the shortest form and the binary value may round apart.
        fc.pre(Math.abs(frac - 0.5) > 1e-6 && scaled < 1e15);
        const fixed = x.toFixed(places);
        const expected = /^-0(\.0*)?$/.test(fixed) ? fixed.slice(1) : fixed;
        expect(decimalText(x, places)).toBe(expected);
      }),
    );
  });

  it('refuses a number that is not finite', () => {
    expect(() => decimalText(Number.NaN, 2)).toThrow(RangeError);
    expect(() => decimalText(Infinity, 2)).toThrow(RangeError);
  });
});
