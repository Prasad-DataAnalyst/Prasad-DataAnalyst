import { describe, expect, it } from 'vitest';
import { typedNumber } from './typed-number';

describe('typedNumber', () => {
  it('reads a number without the spaces around it', () => {
    expect(typedNumber(' 2.5e1 ')).toBe(25);
    expect(typedNumber('-0.5')).toBe(-0.5);
    expect(typedNumber('0')).toBe(0);
  });

  it('gives anything else as it was typed, which can be sent to an engine in another process', () => {
    for (const text of ['', 'many', 'Infinity', '-Infinity', '1e999', 'NaN', '1,5']) {
      expect(typedNumber(` ${text} `)).toBe(text);
      expect(JSON.parse(JSON.stringify(typedNumber(text)))).toBe(text);
    }
  });
});
