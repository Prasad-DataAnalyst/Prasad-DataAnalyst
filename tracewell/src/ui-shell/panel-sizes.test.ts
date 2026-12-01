import { describe, expect, it } from 'vitest';
import { DEFAULT_PANEL_SIZES, panelLayouts, panelSizesOf, panelSizesProblem } from './panel-sizes';

describe('panel sizes', () => {
  it('accepts the defaults and lays them out across and down', () => {
    expect(panelSizesProblem(DEFAULT_PANEL_SIZES)).toBeNull();
    expect(panelLayouts(DEFAULT_PANEL_SIZES)).toEqual({
      across: { tree: 18, centre: 60, properties: 22 },
      down: { workbench: 72, bottom: 28 },
    });
  });

  it('refuses a size outside its panel’s range, naming the panel and the range', () => {
    expect(panelSizesProblem({ tree: 5, properties: 22, bottom: 28 })).toBe(
      'The project tree takes between 10 and 40 per cent.',
    );
    expect(panelSizesProblem({ tree: 18, properties: 41, bottom: 28 })).toBe(
      'The properties panel takes between 12 and 40 per cent.',
    );
    expect(panelSizesProblem({ tree: 18, properties: 22, bottom: Number.NaN })).toBe(
      'The bottom panel takes between 10 and 70 per cent.',
    );
  });

  it('keeps 30 per cent of the width for the views', () => {
    expect(panelSizesProblem({ tree: 35, properties: 36, bottom: 28 })).toBe(
      'The project tree and the properties panel together take at most 70 per cent of the width, so the views keep 30.',
    );
    expect(panelSizesProblem({ tree: 35, properties: 35, bottom: 28 })).toBeNull();
  });

  it('reads the groups’ layouts back as whole per cents', () => {
    expect(panelSizesOf({ tree: 24.6, centre: 55, properties: 20.4 }, { workbench: 64.9, bottom: 35.1 })).toEqual({
      tree: 25,
      properties: 20,
      bottom: 35,
    });
    expect(panelSizesOf({}, {})).toEqual(DEFAULT_PANEL_SIZES);
  });
});
