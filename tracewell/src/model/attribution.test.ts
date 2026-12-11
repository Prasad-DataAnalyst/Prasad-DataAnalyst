import { describe, expect, it } from 'vitest';
import { attributionProblem, recordedAttribution, type AttributionSettings } from './attribution';

const SETTINGS: AttributionSettings = { radius: 200, near: 50, windTolerance: 45 };

describe('attribution settings', () => {
  it('checks the members, then the radius, the near distance and the wind tolerance, in that order', () => {
    const problem = (v: unknown) => attributionProblem(v)?.text ?? null;
    expect(problem(SETTINGS)).toBeNull();
    expect(problem({ radius: 50_000, near: 50_000, windTolerance: 90 })).toBeNull();
    expect(problem({ radius: 0.5, near: 0, windTolerance: 0.5 })).toBeNull();
    expect(problem(null)).toBe('the settings are not an object');
    expect(problem([SETTINGS])).toBe('the settings are not an object');
    expect(problem({ near: 50 })).toBe('the settings have no radius, windTolerance');
    expect(problem({ ...SETTINGS, z: 1, a: 2 })).toBe('the settings have the unknown member a, z');
    const radius = 'the radius is not a distance in metres greater than 0 and at most 50000';
    expect(problem({ ...SETTINGS, radius: 0 })).toBe(radius);
    expect(problem({ ...SETTINGS, radius: 50_000.5 })).toBe(radius);
    expect(problem({ ...SETTINGS, radius: '200' })).toBe(radius);
    expect(problem({ ...SETTINGS, radius: Number.NaN })).toBe(radius);
    const near = 'the near distance is not a distance in metres from 0 to 50000';
    expect(problem({ ...SETTINGS, near: -1 })).toBe(near);
    expect(problem({ ...SETTINGS, near: null })).toBe(near);
    expect(problem({ ...SETTINGS, near: 201 })).toBe('the near distance is greater than the radius');
    const tolerance = 'the wind tolerance is not an angle in degrees greater than 0 and at most 90';
    expect(problem({ ...SETTINGS, windTolerance: 0 })).toBe(tolerance);
    expect(problem({ ...SETTINGS, windTolerance: 91 })).toBe(tolerance);
    expect(problem({ ...SETTINGS, windTolerance: Number.POSITIVE_INFINITY })).toBe(tolerance);
    // The radius is checked before the near distance it bounds.
    expect(problem({ radius: -5, near: 10, windTolerance: 0 })).toBe(radius);
  });

  it('records the settings in member order', () => {
    const shuffled = { windTolerance: 30, near: 10, radius: 100 } as AttributionSettings;
    expect(Object.keys(recordedAttribution(shuffled))).toEqual(['radius', 'near', 'windTolerance']);
    expect(recordedAttribution(shuffled)).toEqual({ radius: 100, near: 10, windTolerance: 30 });
  });
});
