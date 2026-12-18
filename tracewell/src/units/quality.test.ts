import { describe, expect, it } from 'vitest';
import { opcQualityLevel, opcQualityName, qualityLevel, qualityText, qualityWordLevel } from './index';

describe('OPC DA qualities (SAD decision D-49)', () => {
  it.each([
    [192, 'good', 'Good'],
    [195, 'good', 'Good'],
    [216, 'good', 'Good: Local Override'],
    [200, 'good', null],
    [64, 'uncertain', 'Uncertain'],
    [68, 'uncertain', 'Uncertain: Last Usable Value'],
    [72, 'uncertain', null],
    [80, 'uncertain', 'Uncertain: Sensor Not Accurate'],
    [84, 'uncertain', 'Uncertain: Engineering Units Exceeded'],
    [89, 'uncertain', 'Uncertain: Sub-Normal'],
    [0, 'bad', 'Bad'],
    [4, 'bad', 'Bad: Configuration Error'],
    [8, 'bad', 'Bad: Not Connected'],
    [12, 'bad', 'Bad: Device Failure'],
    [16, 'bad', 'Bad: Sensor Failure'],
    [20, 'bad', 'Bad: Last Known Value'],
    [24, 'bad', 'Bad: Comm Failure'],
    [28, 'bad', 'Bad: Out of Service'],
    [32, 'bad', 'Bad: Waiting for Initial Data'],
    [36, 'bad', null],
  ] as const)('%i is %s, named %s', (code, level, name) => {
    expect(opcQualityLevel(code)).toBe(level);
    expect(opcQualityName(code)).toBe(name);
    expect(qualityLevel(code)).toBe(level);
  });

  it.each([128, 160, 191, 256, -1, 192.5, Number.NaN])('%d is none', (code) => {
    expect(opcQualityLevel(code)).toBeNull();
    expect(opcQualityName(code)).toBeNull();
  });
});

describe('quality words (SAD decision D-49)', () => {
  it.each([
    ['Good', 'good'],
    [' GOOD ', 'good'],
    ['GoodLocalOverride', 'good'],
    ['good_clamped', 'good'],
    ['Uncertain', 'uncertain'],
    ['Uncertain_LastUsableValue', 'uncertain'],
    ['uncertain (sub-normal)', 'uncertain'],
    ['BadCommunicationError', 'bad'],
    ['Bad: Comm Failure', 'bad'],
    ['bad', 'bad'],
  ] as const)('%s is %s', (text, level) => {
    expect(qualityWordLevel(text)).toBe(level);
    expect(qualityLevel(text)).toBe(level);
  });

  it.each(['Goodwill', 'badge', 'Uncertainty', 'Not good', 'OK', '', ' '])('%s is none', (text) => {
    expect(qualityWordLevel(text)).toBeNull();
  });

  it('gives no level to other values', () => {
    expect(qualityLevel(null)).toBeNull();
    expect(qualityLevel(true)).toBeNull();
    expect(qualityLevel({ date: '2026-07-01' })).toBeNull();
  });
});

describe('qualityText', () => {
  it('names an OPC DA quality whose substatus has a name, and shows anything else as written', () => {
    expect(qualityText(24)).toBe('24 (Bad: Comm Failure)');
    expect(qualityText(195)).toBe('195 (Good)');
    expect(qualityText(36)).toBe('36');
    expect(qualityText(300)).toBe('300');
    expect(qualityText('BadCommunicationError')).toBe('BadCommunicationError');
    expect(qualityText(false)).toBe('false');
  });
});
