import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { statedBasis, type FractionBasis } from './index';

describe('what a header says its fractions are of', () => {
  // The native engine's unit test reads the same wordings.
  const cases = JSON.parse(readFileSync(new URL('./__fixtures__/gas-bases.json', import.meta.url), 'utf8')) as [
    string,
    FractionBasis | null,
  ][];

  it.each(cases)('%s: %s', (header, basis) => {
    expect(statedBasis(header)).toBe(basis);
  });
});
