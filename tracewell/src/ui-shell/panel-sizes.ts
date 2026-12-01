/**
 * Panel sizes set by typing rather than dragging (WCAG 2.2 2.5.7, Dragging Movements): View › Panel
 * sizes… gives the project tree, properties and bottom panel a size in per cent, and the frame's
 * splitters take it. The rules here are pure, so the dialog and its tests share them.
 */

export interface PanelSizes {
  /** Width of the project tree, per cent of the window. */
  tree: number;
  /** Width of the properties panel, per cent of the window. */
  properties: number;
  /** Height of the bottom panel, per cent of the area below the toolbar. */
  bottom: number;
}

/** The sizes the frame opens with. */
export const DEFAULT_PANEL_SIZES: Readonly<PanelSizes> = Object.freeze({ tree: 18, properties: 22, bottom: 28 });

/** Each panel's range, matching the frame's own limits, and what the panel is called. */
export const PANEL_LIMITS: Readonly<Record<keyof PanelSizes, { min: number; max: number; label: string }>> =
  Object.freeze({
    tree: { min: 10, max: 40, label: 'The project tree' },
    properties: { min: 12, max: 40, label: 'The properties panel' },
    bottom: { min: 10, max: 70, label: 'The bottom panel' },
  });

/** The views between the side panels keep at least this much of the width. */
export const CENTRE_MIN = 30;

/** Why the sizes cannot be applied, or null when they can. */
export function panelSizesProblem(s: PanelSizes): string | null {
  for (const key of ['tree', 'properties', 'bottom'] as const) {
    const { min, max, label } = PANEL_LIMITS[key];
    const v = s[key];
    if (!Number.isFinite(v) || v < min || v > max) return `${label} takes between ${min} and ${max} per cent.`;
  }
  if (s.tree + s.properties > 100 - CENTRE_MIN) {
    return `The project tree and the properties panel together take at most ${100 - CENTRE_MIN} per cent of the width, so the views keep ${CENTRE_MIN}.`;
  }
  return null;
}

/** The layouts of the frame's two splitter groups: across (tree, views, properties) and down. */
export function panelLayouts(s: PanelSizes): {
  across: { tree: number; centre: number; properties: number };
  down: { workbench: number; bottom: number };
} {
  return {
    across: { tree: s.tree, centre: 100 - s.tree - s.properties, properties: s.properties },
    down: { workbench: 100 - s.bottom, bottom: s.bottom },
  };
}

/** The sizes the groups have now, to the nearest whole per cent. */
export function panelSizesOf(across: Record<string, number>, down: Record<string, number>): PanelSizes {
  const round = (v: number | undefined, fallback: number) => (v === undefined ? fallback : Math.round(v));
  return {
    tree: round(across['tree'], DEFAULT_PANEL_SIZES.tree),
    properties: round(across['properties'], DEFAULT_PANEL_SIZES.properties),
    bottom: round(down['bottom'], DEFAULT_PANEL_SIZES.bottom),
  };
}
