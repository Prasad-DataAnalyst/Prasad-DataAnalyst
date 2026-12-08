/**
 * The workbench store: what the window shows right now. The engine owns project state; this store
 * only mirrors the latest summary, plus purely visual state (selection, tabs, layout, theme).
 * Theme, density, the panel layout and saved layouts persist in localStorage, which may be
 * unavailable or throw (private windows, blocked storage), so every access is guarded and the app
 * works the same without it.
 */
import { useMemo } from 'react';
import { create } from 'zustand';
import type {
  DatasetId,
  EngineErrorData,
  JobHandle,
  JobId,
  JobProgress,
  ProjectSummary,
  Role,
  UserProfile,
} from '@tw/model';
import type { EngineEvent, EngineInfo } from '@tw/engine-api';
import {
  arrangePanels,
  deleteLayout,
  hidePanel,
  movePanel,
  readLayout,
  readSavedLayouts,
  saveLayout,
  showPanel,
  type Dock,
  type DockLayout,
  type PanelId,
  type PanelSizes,
  type SavedLayout,
} from './layout';
import type { CentreTab, Selection } from './types';
import {
  DEFAULT_LOCALE,
  isLocale,
  localeInfo,
  setCurrentLocale,
  translator,
  type Direction,
  type Translate,
} from './i18n';

export interface TrackedJob {
  handle: JobHandle;
  label: string;
  progress: JobProgress | null;
  state: 'running' | 'paused' | 'done' | 'failed' | 'cancelled';
  /** Asked to pause and not at a pause point yet (NFR-05, decision D-33). */
  pausing?: boolean;
  error?: EngineErrorData;
}

export interface WorkbenchState {
  project: ProjectSummary | null;
  /** Who is working (FR-AUD-03), as the app set it on the engine; the project summary's user is the engine's word. */
  user: UserProfile | null;
  engineInfo: EngineInfo | null;
  selection: Selection;
  tabs: CentreTab[];
  activeTabId: string | null;
  /** Where each panel is docked and how large each dock is (UI-06, decision D-27). */
  layout: DockLayout;
  /**
   * Counts the layouts set by a command or dialog rather than by dragging a splitter, so the frame
   * knows to give its splitters the new sizes.
   */
  layoutVersion: number;
  savedLayouts: SavedLayout[];
  jobs: Record<JobId, TrackedJob>;
  theme: 'light' | 'dark';
  density: 'compact' | 'comfortable';
  /** The interface's language (UI-09, decision D-29), a tag from LOCALES. */
  locale: string;
  lastError: EngineErrorData | null;
  setProject(p: ProjectSummary | null): void;
  setUser(u: UserProfile | null): void;
  setEngineInfo(i: EngineInfo | null): void;
  select(s: Selection): void;
  openTab(t: CentreTab): void;
  closeTab(id: string): void;
  activateTab(id: string): void;
  /** The panel in front of its dock; a hidden panel goes back to the dock it started in. */
  showPanel(panel: PanelId): void;
  movePanel(panel: PanelId, dock: Dock): void;
  hidePanel(panel: PanelId): void;
  arrangePanels(places: Readonly<Record<PanelId, Dock | null>>): void;
  /** A whole layout, such as a saved one or the default. */
  applyLayout(layout: DockLayout): void;
  /** Dock sizes from the splitters (`set` false) or set by a dialog (`set` true). */
  setPanelSizes(sizes: PanelSizes, set: boolean): void;
  saveLayoutAs(name: string): void;
  deleteSavedLayout(name: string): void;
  trackJob(h: JobHandle, label: string): void;
  updateJob(e: EngineEvent): void;
  /** Marks a job as asked to pause, or not, until the engine says it has paused. */
  setPausing(jobId: JobId, pausing: boolean): void;
  setTheme(t: 'light' | 'dark'): void;
  setDensity(d: 'compact' | 'comfortable'): void;
  setLocale(id: string): void;
  showError(e: EngineErrorData | null): void;
}

export const PREFS_KEY = 'tracewell.prefs.v1';

interface Prefs {
  theme: 'light' | 'dark';
  density: 'compact' | 'comfortable';
  locale: string;
}

const DEFAULT_PREFS: Prefs = { theme: 'light', density: 'compact', locale: DEFAULT_LOCALE };

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadPrefs(): Prefs {
  try {
    const raw = storage()?.getItem(PREFS_KEY);
    if (raw === null || raw === undefined) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<Prefs>;
    return {
      theme: parsed.theme === 'dark' ? 'dark' : 'light',
      density: parsed.density === 'comfortable' ? 'comfortable' : 'compact',
      locale: isLocale(parsed.locale) ? parsed.locale : DEFAULT_LOCALE,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function savePrefs(p: Prefs): void {
  try {
    storage()?.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    // Preferences are a convenience; failing to store them must never interrupt work.
  }
}

/** Gives the page the language and the writing direction, for assistive technology and the layout. */
function applyLocaleToPage(id: string): void {
  const info = setCurrentLocale(id);
  if (typeof document === 'undefined') return;
  document.documentElement.lang = info.id;
  document.documentElement.dir = info.dir;
}

/** The current layout and the saved ones, kept in browser storage like the other preferences. */
export const LAYOUT_KEY = 'tracewell.layout.v1';
export const SAVED_LAYOUTS_KEY = 'tracewell.layouts.v1';

function loadStored<T>(key: string, read: (v: unknown) => T): T {
  try {
    const raw = storage()?.getItem(key);
    return read(raw === null || raw === undefined ? undefined : (JSON.parse(raw) as unknown));
  } catch {
    return read(undefined);
  }
}

function store(key: string, value: unknown): void {
  try {
    storage()?.setItem(key, JSON.stringify(value));
  } catch {
    // As for the preferences: a layout not stored is no reason to interrupt work.
  }
}

/** Tabs of the same kind for the same dataset are one tab: opening again focuses it. */
function sameTab(a: CentreTab, b: CentreTab): boolean {
  return a.id === b.id || (a.kind === b.kind && a.datasetId === b.datasetId && a.previewId === b.previewId);
}

export function createWorkbenchStore() {
  const prefs = loadPrefs();
  applyLocaleToPage(prefs.locale);
  return create<WorkbenchState>()((set, get) => {
    /** A layout changed by a command or dialog: kept, stored, and handed to the splitters. */
    const relayout = (layout: DockLayout) => {
      store(LAYOUT_KEY, layout);
      return { layout, layoutVersion: get().layoutVersion + 1 };
    };
    return {
      project: null,
      user: null,
      engineInfo: null,
      selection: { kind: 'none' },
      tabs: [],
      activeTabId: null,
      layout: loadStored(LAYOUT_KEY, readLayout),
      layoutVersion: 0,
      savedLayouts: loadStored(SAVED_LAYOUTS_KEY, readSavedLayouts),
      jobs: {},
      theme: prefs.theme,
      density: prefs.density,
      locale: prefs.locale,
      lastError: null,

      setProject: (project) => set({ project }),
      setUser: (user) => set({ user }),
      setEngineInfo: (engineInfo) => set({ engineInfo }),
      select: (selection) => set({ selection }),

      openTab: (tab) => {
        const existing = get().tabs.find((t) => sameTab(t, tab));
        if (existing !== undefined) {
          set({ activeTabId: existing.id });
          return;
        }
        set((s) => ({ tabs: [...s.tabs, tab], activeTabId: tab.id }));
      },

      closeTab: (id) =>
        set((s) => {
          const index = s.tabs.findIndex((t) => t.id === id);
          if (index < 0) return {};
          const tabs = s.tabs.filter((t) => t.id !== id);
          const neighbour = tabs[Math.min(index, tabs.length - 1)];
          return { tabs, activeTabId: s.activeTabId === id ? (neighbour?.id ?? null) : s.activeTabId };
        }),

      activateTab: (id) => {
        if (get().tabs.some((t) => t.id === id)) set({ activeTabId: id });
      },

      showPanel: (panel) => {
        const next = showPanel(get().layout, panel);
        if (next !== get().layout) set(relayout(next));
      },
      movePanel: (panel, dock) => set(relayout(movePanel(get().layout, panel, dock))),
      hidePanel: (panel) => set(relayout(hidePanel(get().layout, panel))),
      arrangePanels: (places) => set(relayout(arrangePanels(get().layout, places))),
      applyLayout: (layout) => set(relayout(readLayout(layout))),
      setPanelSizes: (sizes, fromDialog) => {
        const layout = { ...get().layout, sizes };
        if (fromDialog) {
          set(relayout(layout));
          return;
        }
        store(LAYOUT_KEY, layout);
        set({ layout });
      },
      saveLayoutAs: (name) => {
        const savedLayouts = saveLayout(get().savedLayouts, name, get().layout);
        store(SAVED_LAYOUTS_KEY, savedLayouts);
        set({ savedLayouts });
      },
      deleteSavedLayout: (name) => {
        const savedLayouts = deleteLayout(get().savedLayouts, name);
        store(SAVED_LAYOUTS_KEY, savedLayouts);
        set({ savedLayouts });
      },

      trackJob: (handle, label) =>
        set((s) => ({ jobs: { ...s.jobs, [handle.jobId]: { handle, label, progress: null, state: 'running' } } })),

      updateJob: (e) => {
        if (!e.type.startsWith('job.') || !('jobId' in e)) return;
        const job = get().jobs[e.jobId];
        if (job === undefined || (job.state !== 'running' && job.state !== 'paused')) return;
        let next: TrackedJob;
        switch (e.type) {
          case 'job.progress':
            next = { ...job, progress: e.progress };
            break;
          case 'job.paused':
            next = { ...job, state: 'paused', pausing: false };
            break;
          case 'job.resumed':
            next = { ...job, state: 'running', pausing: false };
            break;
          case 'job.done':
            next = { ...job, state: 'done' };
            break;
          case 'job.failed':
            next = { ...job, state: 'failed', error: e.error };
            break;
          case 'job.cancelled':
            next = { ...job, state: 'cancelled' };
            break;
          default:
            return;
        }
        set((s) => ({ jobs: { ...s.jobs, [e.jobId]: next } }));
      },

      setPausing: (jobId, pausing) => {
        const job = get().jobs[jobId];
        if (job === undefined) return;
        set((s) => ({ jobs: { ...s.jobs, [jobId]: { ...job, pausing } } }));
      },

      setTheme: (theme) => {
        set({ theme });
        savePrefs({ theme, density: get().density, locale: get().locale });
      },
      setDensity: (density) => {
        set({ density });
        savePrefs({ theme: get().theme, density, locale: get().locale });
      },
      setLocale: (id) => {
        const locale = isLocale(id) ? id : DEFAULT_LOCALE;
        applyLocaleToPage(locale);
        set({ locale });
        savePrefs({ theme: get().theme, density: get().density, locale });
      },
      showError: (lastError) => set({ lastError }),
    };
  });
}

export const useWorkbench = createWorkbenchStore();

/** The translator for the interface's language; a component that uses it draws again when the language changes. */
export function useT(): Translate {
  const locale = useWorkbench((s) => s.locale);
  return useMemo(() => translator(locale), [locale]);
}

/** The writing direction of the interface's language, for keys that follow what the eye sees. */
export function useDirection(): Direction {
  return localeInfo(useWorkbench((s) => s.locale)).dir;
}

/** The role at work: the open project's user, else the profile the app set (FR-AUD-03). */
/** The dataset a command acts on: the active tab's, else the selected one's, else the first. */
export function activeDataset(
  s: Pick<WorkbenchState, 'tabs' | 'activeTabId' | 'selection' | 'project'>,
): DatasetId | null {
  const tab = s.tabs.find((t) => t.id === s.activeTabId);
  if (tab?.datasetId !== undefined) return tab.datasetId;
  if ('datasetId' in s.selection && s.selection.datasetId !== undefined) return s.selection.datasetId;
  return s.project?.datasets[0]?.id ?? null;
}

export function roleOf(s: Pick<WorkbenchState, 'project' | 'user'>): Role {
  return s.project?.user.role ?? s.user?.role ?? 'Analyst';
}
