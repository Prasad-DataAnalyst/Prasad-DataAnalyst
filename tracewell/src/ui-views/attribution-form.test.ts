import { describe, expect, it } from 'vitest';
import { attributionFields, attributionFromFields, sameAttribution } from './attribution-form';

describe('the attribution settings form', () => {
  it('starts from the settings, or from the usual ones for a project without settings', () => {
    expect(attributionFields(null)).toEqual({ radius: '200', near: '50', windTolerance: '45' });
    expect(attributionFields({ radius: 1500, near: 0, windTolerance: 22.5 })).toEqual({
      radius: '1500',
      near: '0',
      windTolerance: '22.5',
    });
  });

  it('sends numbers as typed, and what is not a number as its text for the engine to explain', () => {
    expect(attributionFromFields({ radius: ' 250 ', near: '0', windTolerance: '30' })).toEqual({
      radius: 250,
      near: 0,
      windTolerance: 30,
    });
    // Neither an empty field nor text is a number; neither is sent as one that cannot be sent at all.
    const s = attributionFromFields({ radius: '', near: 'about 10', windTolerance: 'Infinity' });
    expect(s).toEqual({ radius: '', near: 'about 10', windTolerance: 'Infinity' });
  });

  it('tells settings that are the same apart from those that are not', () => {
    const s = { radius: 200, near: 50, windTolerance: 45 };
    expect(sameAttribution(s, { ...s })).toBe(true);
    expect(sameAttribution(s, null)).toBe(false);
    expect(sameAttribution(s, { ...s, near: 40 })).toBe(false);
    expect(sameAttribution(s, { ...s, windTolerance: 30 })).toBe(false);
  });
});
