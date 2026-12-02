/**
 * Dockable panels and saved layouts (UI-06, SAD decision D-27). The frame has three docks around
 * the views, left, right and bottom, and five panels to put in them: Project, Properties, Issues,
 * Log and Jobs. A dock with more than one panel shows them as tabs; an empty dock takes no room; a
 * panel in no dock is hidden. A layout is where each panel is, which one is in front of each dock
 * and how large each dock is. Panels are arranged and sized with commands and dialogs, never only
 * by dragging (WCAG 2.2 2.5.7). The rules here are pure, so the store, the dialogs and the tests
 * share them; anything read back from browser storage is checked before it is used.
 */

import { msg, t as translateNow, type Direction, type Translate } from './i18n';

export type PanelId = 'project' | 'properties' | 'issues' | 'log' | 'jobs';
/**
 * A dock. Left and right are the start and end sides of the window: in a right-to-left language
 * the frame is mirrored, so the left dock is on the right, and its name says so (dockSide).
 */
export type Dock = 'left' | 'right' | 'bottom';

/** The panels, in the order they are listed, with their titles and the dock each starts in. */
export const PANELS: readonly { id: PanelId; title: string; home: Dock }[] = [
  { id: 'project', title: msg('Project'), home: 'left' },
  { id: 'properties', title: msg('Properties'), home: 'right' },
  { id: 'issues', title: msg('Issues'), home: 'bottom' },
  { id: 'log', title: msg('Log'), home: 'bottom' },
  { id: 'jobs', title: msg('Jobs'), home: 'bottom' },
];

export const DOCKS: readonly { id: Dock }[] = [{ id: 'left' }, { id: 'right' }, { id: 'bottom' }];

export function panelTitle(id: PanelId, t: Translate = translateNow): string {
  const title = PANELS.find((p) => p.id === id)?.title;
  return title === undefined ? id : t(title);
}

/** The side of the window a dock is on. */
export function dockSide(dock: Dock, dir: Direction): Dock {
  if (dock === 'bottom' || dir === 'ltr') return dock;
  return dock === 'left' ? 'right' : 'left';
}

const DOCK_TITLES: Readonly<Record<Dock, string>> = {
  left: msg('Left dock'),
  right: msg('Right dock'),
  bottom: msg('Bottom dock'),
};

/** A dock's name, by the side of the window it is on. */
export function dockTitle(dock: Dock, dir: Direction = 'ltr', t: Translate = translateNow): string {
  return t(DOCK_TITLES[dockSide(dock, dir)]);
}

/** How large each dock is: the side docks in per cent of the window's width, the bottom one of the work area's height. */
export interface PanelSizes {
  left: number;
  right: number;
  bottom: number;
}

export interface DockLayout {
  /** The panels in each dock, in tab order. A panel is in one dock at most; in none, it is hidden. */
  docks: Record<Dock, PanelId[]>;
  /** The panel in front of each dock, or null when the dock is empty. */
  front: Record<Dock, PanelId | null>;
  sizes: PanelSizes;
}

export const DEFAULT_PANEL_SIZES: Readonly<PanelSizes> = Object.freeze({ left: 18, right: 22, bottom: 28 });

const DEFAULT: DockLayout = {
  docks: { left: ['project'], right: ['properties'], bottom: ['issues', 'log', 'jobs'] },
  front: { left: 'project', right: 'properties', bottom: 'issues' },
  sizes: { ...DEFAULT_PANEL_SIZES },
};
export const DEFAULT_LAYOUT: Readonly<DockLayout> = Object.freeze(DEFAULT);

/** A layout of one's own: the default, copied, so it can be changed. */
export function defaultLayout(): DockLayout {
  return structuredClone(DEFAULT_LAYOUT) as DockLayout;
}

/** Each dock's range, matching the frame's own limits. */
export const PANEL_LIMITS: Readonly<Record<Dock, { min: number; max: number }>> = Object.freeze({
  left: { min: 10, max: 40 },
  right: { min: 10, max: 40 },
  bottom: { min: 10, max: 70 },
});

/** What a dock out of its range is told, by the side of the window it is on. */
const OUT_OF_RANGE: Readonly<Record<Dock, string>> = {
  left: msg('The left dock takes between {min} and {max} per cent.'),
  right: msg('The right dock takes between {min} and {max} per cent.'),
  bottom: msg('The bottom dock takes between {min} and {max} per cent.'),
};

/** The views between the side docks keep at least this much of the width. */
export const CENTRE_MIN = 30;

export function dockOf(layout: DockLayout, panel: PanelId): Dock | null {
  return DOCKS.find((d) => layout.docks[d.id].includes(panel))?.id ?? null;
}

/** Which docks hold a panel, and so take room. */
export function docksInUse(layout: DockLayout): Record<Dock, boolean> {
  return {
    left: layout.docks.left.length > 0,
    right: layout.docks.right.length > 0,
    bottom: layout.docks.bottom.length > 0,
  };
}

function withoutPanel(layout: DockLayout, panel: PanelId): DockLayout {
  const next = structuredClone(layout);
  for (const d of DOCKS) {
    const list = next.docks[d.id];
    const at = list.indexOf(panel);
    if (at < 0) continue;
    list.splice(at, 1);
    if (next.front[d.id] === panel) next.front[d.id] = list[Math.min(at, list.length - 1)] ?? null;
  }
  return next;
}

/** The panel moved to the end of a dock, in front of it. */
export function movePanel(layout: DockLayout, panel: PanelId, dock: Dock): DockLayout {
  const next = withoutPanel(layout, panel);
  next.docks[dock].push(panel);
  next.front[dock] = panel;
  return next;
}

/** The panel taken out of its dock; it shows again from the View menu. */
export function hidePanel(layout: DockLayout, panel: PanelId): DockLayout {
  return withoutPanel(layout, panel);
}

/** The panel in front of its dock; a hidden panel goes back to the dock it started in. */
export function showPanel(layout: DockLayout, panel: PanelId): DockLayout {
  const dock = dockOf(layout, panel);
  if (dock === null) return movePanel(layout, panel, PANELS.find((p) => p.id === panel)?.home ?? 'bottom');
  if (layout.front[dock] === panel) return layout;
  return { ...layout, front: { ...layout.front, [dock]: panel } };
}

/**
 * The panels put where the Panels dialog says, each in its dock or hidden. A panel that stays in
 * its dock keeps its place there; one that moves joins the end of its new dock.
 */
export function arrangePanels(layout: DockLayout, places: Readonly<Record<PanelId, Dock | null>>): DockLayout {
  let next = structuredClone(layout);
  for (const p of PANELS) {
    const to = places[p.id];
    const at = dockOf(next, p.id);
    if (to === at) continue;
    next = to === null ? hidePanel(next, p.id) : movePanel(next, p.id, to);
  }
  // A dock left with panels but nothing in front shows its first.
  for (const d of DOCKS) {
    const front = next.front[d.id];
    if (front === null || !next.docks[d.id].includes(front)) next.front[d.id] = next.docks[d.id][0] ?? null;
  }
  return next;
}

/** Why the sizes cannot be applied to the docks in use, or null when they can. */
export function panelSizesProblem(
  s: PanelSizes,
  inUse: Readonly<Record<Dock, boolean>>,
  dir: Direction = 'ltr',
  t: Translate = translateNow,
): string | null {
  for (const d of DOCKS) {
    if (!inUse[d.id]) continue;
    const { min, max } = PANEL_LIMITS[d.id];
    const v = s[d.id];
    if (!Number.isFinite(v) || v < min || v > max) return t(OUT_OF_RANGE[dockSide(d.id, dir)], { min, max });
  }
  const sides = (inUse.left ? s.left : 0) + (inUse.right ? s.right : 0);
  if (inUse.left && inUse.right && sides > 100 - CENTRE_MIN) {
    return t('The left and right docks together take at most {most} per cent of the width, so the views keep {keep}.', {
      most: 100 - CENTRE_MIN,
      keep: CENTRE_MIN,
    });
  }
  return null;
}

/** The layouts of the frame's two splitter groups, across (left, views, right) and down, for the docks in use. */
export function panelLayouts(
  s: PanelSizes,
  inUse: Readonly<Record<Dock, boolean>>,
): { across: Record<string, number>; down: Record<string, number> } {
  const across: Record<string, number> = {};
  if (inUse.left) across['left'] = s.left;
  across['centre'] = 100 - (inUse.left ? s.left : 0) - (inUse.right ? s.right : 0);
  if (inUse.right) across['right'] = s.right;
  const down: Record<string, number> = inUse.bottom
    ? { workbench: 100 - s.bottom, bottom: s.bottom }
    : { workbench: 100 };
  return { across, down };
}

/** The sizes the groups have now, to the nearest whole per cent; a dock not in use keeps its size. */
export function panelSizesOf(
  across: Record<string, number>,
  down: Record<string, number>,
  before: PanelSizes,
): PanelSizes {
  const round = (v: number | undefined, fallback: number) => (v === undefined ? fallback : Math.round(v));
  return {
    left: round(across['left'], before.left),
    right: round(across['right'], before.right),
    bottom: round(down['bottom'], before.bottom),
  };
}

const isPanel = (v: unknown): v is PanelId => PANELS.some((p) => p.id === v);
const clamp = (v: unknown, d: Dock): number => {
  const { min, max } = PANEL_LIMITS[d];
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : DEFAULT_PANEL_SIZES[d];
};

/**
 * A layout read back from storage, made sound: unknown panels dropped, a panel in two docks kept
 * in the first, fronts that are in their docks, and sizes within their ranges. Anything that is
 * not a layout at all gives the default.
 */
export function readLayout(value: unknown): DockLayout {
  if (typeof value !== 'object' || value === null) return defaultLayout();
  const v = value as { docks?: unknown; front?: unknown; sizes?: unknown };
  if (typeof v.docks !== 'object' || v.docks === null) return defaultLayout();
  const seen = new Set<PanelId>();
  const docks = { left: [], right: [], bottom: [] } as Record<Dock, PanelId[]>;
  for (const d of DOCKS) {
    const list = (v.docks as Record<string, unknown>)[d.id];
    if (!Array.isArray(list)) continue;
    for (const p of list) {
      if (isPanel(p) && !seen.has(p)) {
        seen.add(p);
        docks[d.id].push(p);
      }
    }
  }
  const frontIn = (typeof v.front === 'object' && v.front !== null ? v.front : {}) as Record<string, unknown>;
  const front = {} as Record<Dock, PanelId | null>;
  for (const d of DOCKS) {
    const f = frontIn[d.id];
    front[d.id] = isPanel(f) && docks[d.id].includes(f) ? f : (docks[d.id][0] ?? null);
  }
  const sizesIn = (typeof v.sizes === 'object' && v.sizes !== null ? v.sizes : {}) as Record<string, unknown>;
  const sizes = {
    left: clamp(sizesIn['left'], 'left'),
    right: clamp(sizesIn['right'], 'right'),
    bottom: clamp(sizesIn['bottom'], 'bottom'),
  };
  if (sizes.left + sizes.right > 100 - CENTRE_MIN) {
    sizes.left = DEFAULT_PANEL_SIZES.left;
    sizes.right = DEFAULT_PANEL_SIZES.right;
  }
  return { docks, front, sizes };
}

/** A layout saved under a name (View › Layouts…). */
export interface SavedLayout {
  name: string;
  layout: DockLayout;
}

export const LAYOUT_NAME_MAX = 40;

/** Why a layout cannot be saved under this name, or null when it can. */
export function layoutNameProblem(name: string, t: Translate = translateNow): string | null {
  const n = name.trim();
  if (n === '') return t('Name the layout.');
  if (n.length > LAYOUT_NAME_MAX) return t("A layout's name is at most {max} characters.", { max: LAYOUT_NAME_MAX });
  return null;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The saved layouts with this one added, or put in place of the one with the same name. */
export function saveLayout(saved: readonly SavedLayout[], name: string, layout: DockLayout): SavedLayout[] {
  const entry = { name: name.trim(), layout: structuredClone(layout) };
  const at = saved.findIndex((s) => sameName(s.name, name));
  if (at < 0) return [...saved, entry];
  return saved.map((s, i) => (i === at ? entry : s));
}

export function deleteLayout(saved: readonly SavedLayout[], name: string): SavedLayout[] {
  return saved.filter((s) => !sameName(s.name, name));
}

/** Saved layouts read back from storage: each with a usable name and a layout made sound. */
export function readSavedLayouts(value: unknown): SavedLayout[] {
  if (!Array.isArray(value)) return [];
  let out: SavedLayout[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue;
    const { name, layout } = item as { name?: unknown; layout?: unknown };
    if (typeof name !== 'string' || layoutNameProblem(name) !== null) continue;
    out = saveLayout(out, name, readLayout(layout));
  }
  return out;
}
