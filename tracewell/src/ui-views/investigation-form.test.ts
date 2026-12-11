import { describe, expect, it } from 'vitest';
import { investigationProblem, recordedInvestigation, type Investigation } from '@tw/model';
import { investigationFields, investigationFromFields, sameInvestigation } from './investigation-form';

const FOUND: Investigation = {
  site: 'North',
  cause: 'missing-source',
  explanation: 'A compressor vent the register lacks.',
  adjustment: -0.000_125,
  uncertainty: 999.5,
};

describe('the investigation form', () => {
  it('turns an investigation into fields and back unchanged', () => {
    const f = investigationFields(FOUND);
    expect(f).toEqual({
      cause: 'missing-source',
      explanation: 'A compressor vent the register lacks.',
      adjustment: '-0.000125',
      uncertainty: '999.5',
    });
    expect(investigationFromFields('North', f)).toEqual(FOUND);
    expect(sameInvestigation(investigationFromFields('North', f), FOUND)).toBe(true);
  });

  it('starts a site without one empty, and reads an empty adjustment as none and an empty uncertainty as unstated', () => {
    const f = investigationFields(null);
    expect(f).toEqual({ cause: '', explanation: '', adjustment: '', uncertainty: '' });
    const i = investigationFromFields('North', {
      ...f,
      cause: 'other',
      explanation: 'Nothing found.',
      adjustment: ' ',
    });
    expect(i).toEqual({
      site: 'North',
      cause: 'other',
      explanation: 'Nothing found.',
      adjustment: 0,
      uncertainty: null,
    });
    expect(investigationProblem(i)).toBeNull();
    expect(investigationFields({ ...FOUND, adjustment: 0, uncertainty: null })).toMatchObject({
      adjustment: '0',
      uncertainty: '',
    });
  });

  it('sends what is not a finite number as typed, for the engine to explain', () => {
    const f = investigationFields(FOUND);
    for (const [adjustment, uncertainty] of [
      [' many ', '40'],
      ['Infinity', '40'],
      ['1e999', '40'],
      ['2.5', ' NaN '],
      ['2.5', 'ten'],
    ]) {
      const i = investigationFromFields('North', {
        ...f,
        adjustment: adjustment ?? '',
        uncertainty: uncertainty ?? '',
      });
      expect(investigationProblem(i)).not.toBeNull();
      // Nothing that cannot be sent: the desktop engine is given every value as typed.
      expect(JSON.parse(JSON.stringify(i))).toEqual(i);
    }
    expect(investigationFromFields('North', { ...f, adjustment: ' many ' }).adjustment).toBe('many');
    expect(investigationFromFields('North', { ...f, adjustment: ' 2.5e1 ', uncertainty: ' 7 ' })).toMatchObject({
      adjustment: 25,
      uncertainty: 7,
    });
  });

  it('tells a change from the investigation recorded, as the engine records it', () => {
    expect(sameInvestigation(FOUND, null)).toBe(false);
    const typed = { ...FOUND, explanation: `  ${FOUND.explanation}\n` };
    expect(sameInvestigation(typed, recordedInvestigation(FOUND))).toBe(true);
    expect(sameInvestigation({ ...FOUND, adjustment: -0 }, { ...FOUND, adjustment: 0 })).toBe(true);
    for (const change of [
      { cause: 'other' as const },
      { explanation: 'Another finding.' },
      { adjustment: 1 },
      { uncertainty: null },
      { uncertainty: 999 },
    ]) {
      expect(sameInvestigation({ ...FOUND, ...change }, FOUND)).toBe(false);
    }
  });
});
