import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultLayout } from './layout';
import { currentLocale } from './i18n';
import { LAYOUT_KEY, PREFS_KEY, SAVED_LAYOUTS_KEY, createWorkbenchStore, loadPrefs } from './store';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('tabs', () => {
  it('de-duplicates by kind and dataset and focuses the existing tab', () => {
    const store = createWorkbenchStore();
    store.getState().openTab({ id: 't1', kind: 'data', title: 'Data d1', datasetId: 'd1' });
    store.getState().openTab({ id: 't2', kind: 'issues', title: 'Issues', datasetId: 'd1' });
    store.getState().openTab({ id: 't3', kind: 'data', title: 'Data d1 again', datasetId: 'd1' });
    expect(store.getState().tabs.map((t) => t.id)).toEqual(['t1', 't2']);
    expect(store.getState().activeTabId).toBe('t1');
    store.getState().openTab({ id: 't4', kind: 'data', title: 'Data d2', datasetId: 'd2' });
    expect(store.getState().tabs).toHaveLength(3);
  });

  it('activates a neighbour when the active tab closes', () => {
    const store = createWorkbenchStore();
    for (const id of ['a', 'b', 'c']) store.getState().openTab({ id, kind: 'data', title: id, datasetId: `d${id}` });
    store.getState().activateTab('b');
    store.getState().closeTab('b');
    expect(store.getState().activeTabId).toBe('c');
    store.getState().closeTab('c');
    expect(store.getState().activeTabId).toBe('a');
    store.getState().closeTab('a');
    expect(store.getState().activeTabId).toBeNull();
  });

  it('ignores activating an unknown tab', () => {
    const store = createWorkbenchStore();
    store.getState().activateTab('nope');
    expect(store.getState().activeTabId).toBeNull();
  });
});

describe('jobs', () => {
  const handle = { jobId: 'j1', kind: 'import' as const };

  it('moves from running to done with progress on the way', () => {
    const store = createWorkbenchStore();
    store.getState().trackJob(handle, 'Importing');
    store
      .getState()
      .updateJob({ type: 'job.progress', jobId: 'j1', progress: { phase: 'read', done: 5, unit: 'rows' } });
    expect(store.getState().jobs['j1']).toMatchObject({ state: 'running', progress: { done: 5 } });
    store.getState().updateJob({ type: 'job.done', jobId: 'j1' });
    expect(store.getState().jobs['j1']?.state).toBe('done');
  });

  it('records the error of a failed job', () => {
    const store = createWorkbenchStore();
    store.getState().trackJob(handle, 'Importing');
    const error = { code: 'PARSE_FAILED' as const, message: 'Bad file.', fix: 'Check the file.' };
    store.getState().updateJob({ type: 'job.failed', jobId: 'j1', error });
    expect(store.getState().jobs['j1']).toMatchObject({ state: 'failed', error });
  });

  it('does not reopen a finished job on a late progress event', () => {
    const store = createWorkbenchStore();
    store.getState().trackJob(handle, 'Importing');
    store.getState().updateJob({ type: 'job.cancelled', jobId: 'j1' });
    store
      .getState()
      .updateJob({ type: 'job.progress', jobId: 'j1', progress: { phase: 'read', done: 9, unit: 'rows' } });
    expect(store.getState().jobs['j1']).toMatchObject({ state: 'cancelled', progress: null });
  });

  it('follows a job that pauses and goes on (NFR-05), and ends a paused job that is cancelled', () => {
    const store = createWorkbenchStore();
    store.getState().trackJob(handle, 'Importing');
    store
      .getState()
      .updateJob({ type: 'job.progress', jobId: 'j1', progress: { phase: 'read', done: 5, unit: 'rows' } });
    store.getState().setPausing('j1', true);
    expect(store.getState().jobs['j1']).toMatchObject({ state: 'running', pausing: true });
    store.getState().updateJob({ type: 'job.paused', jobId: 'j1' });
    expect(store.getState().jobs['j1']).toMatchObject({ state: 'paused', pausing: false, progress: { done: 5 } });
    store.getState().updateJob({ type: 'job.resumed', jobId: 'j1' });
    expect(store.getState().jobs['j1']).toMatchObject({ state: 'running', pausing: false });
    store.getState().updateJob({ type: 'job.paused', jobId: 'j1' });
    store.getState().updateJob({ type: 'job.cancelled', jobId: 'j1' });
    expect(store.getState().jobs['j1']?.state).toBe('cancelled');
    // A finished job does not pause on a late event, and an unknown job is not tracked.
    store.getState().updateJob({ type: 'job.paused', jobId: 'j1' });
    store.getState().setPausing('other', true);
    expect(store.getState().jobs['j1']?.state).toBe('cancelled');
    expect(Object.keys(store.getState().jobs)).toEqual(['j1']);
  });

  it('ignores events for jobs it does not track and non-job events', () => {
    const store = createWorkbenchStore();
    store.getState().updateJob({ type: 'job.done', jobId: 'other' });
    store.getState().updateJob({ type: 'log', level: 'info', message: 'x', at: '2026-10-19T09:00:00.000Z' });
    expect(store.getState().jobs).toEqual({});
  });
});

describe('preferences', () => {
  it('survive a localStorage that throws on every access', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    });
    const store = createWorkbenchStore();
    expect(store.getState().theme).toBe('light');
    expect(() => store.getState().setTheme('dark')).not.toThrow();
    expect(store.getState().theme).toBe('dark');
  });

  it('round-trip through localStorage', () => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => data.set(k, v),
    });
    const store = createWorkbenchStore();
    store.getState().setTheme('dark');
    store.getState().setDensity('comfortable');
    store.getState().setLocale('ar-XB');
    expect(JSON.parse(data.get(PREFS_KEY) ?? '{}')).toEqual({ theme: 'dark', density: 'comfortable', locale: 'ar-XB' });
    expect(createWorkbenchStore().getState()).toMatchObject({ theme: 'dark', density: 'comfortable', locale: 'ar-XB' });
    // The language in use follows, for messages shown outside the components.
    expect(currentLocale().id).toBe('ar-XB');
    store.getState().setLocale('xx');
    expect(store.getState().locale).toBe('en');
    expect(currentLocale().id).toBe('en');
  });

  it('fall back to defaults for corrupt or unexpected stored values', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => '{"theme":"neon","density":7,"locale":"tlh"}',
      setItem: () => undefined,
    });
    expect(loadPrefs()).toEqual({ theme: 'light', density: 'compact', locale: 'en' });
    vi.stubGlobal('localStorage', { getItem: () => 'not json', setItem: () => undefined });
    expect(loadPrefs()).toEqual({ theme: 'light', density: 'compact', locale: 'en' });
  });
});

describe('panel layout', () => {
  const memory = () => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => data.set(k, v),
    });
    return data;
  };

  it('moves, hides and shows panels, each change kept and counted for the splitters', () => {
    const data = memory();
    const store = createWorkbenchStore();
    expect(store.getState().layout).toEqual(defaultLayout());
    store.getState().movePanel('properties', 'left');
    expect(store.getState().layout.docks.left).toEqual(['project', 'properties']);
    expect(store.getState().layoutVersion).toBe(1);
    store.getState().hidePanel('log');
    store.getState().showPanel('jobs');
    expect(store.getState().layout.docks.bottom).toEqual(['issues', 'jobs']);
    expect(store.getState().layout.front.bottom).toBe('jobs');
    // A panel already in front changes nothing.
    store.getState().showPanel('jobs');
    expect(store.getState().layoutVersion).toBe(3);
    expect(JSON.parse(data.get(LAYOUT_KEY) ?? '{}')).toEqual(store.getState().layout);
    // A new window opens with the layout left behind.
    expect(createWorkbenchStore().getState().layout).toEqual(store.getState().layout);
  });

  it('keeps dragged sizes without telling the splitters, and gives them sizes a dialog sets', () => {
    memory();
    const store = createWorkbenchStore();
    store.getState().setPanelSizes({ left: 25, right: 20, bottom: 30 }, false);
    expect(store.getState().layout.sizes).toEqual({ left: 25, right: 20, bottom: 30 });
    expect(store.getState().layoutVersion).toBe(0);
    store.getState().setPanelSizes({ left: 18, right: 22, bottom: 28 }, true);
    expect(store.getState().layoutVersion).toBe(1);
  });

  it('saves, applies and deletes named layouts, which outlast the window', () => {
    const data = memory();
    const store = createWorkbenchStore();
    store.getState().arrangePanels({ project: 'left', properties: 'left', issues: 'bottom', log: null, jobs: null });
    store.getState().saveLayoutAs('Review');
    expect(store.getState().savedLayouts.map((s) => s.name)).toEqual(['Review']);
    store.getState().applyLayout(defaultLayout());
    expect(store.getState().layout).toEqual(defaultLayout());
    const again = createWorkbenchStore();
    const review = again.getState().savedLayouts[0]?.layout;
    expect(review?.docks).toEqual({ left: ['project', 'properties'], right: [], bottom: ['issues'] });
    again.getState().deleteSavedLayout('review');
    expect(JSON.parse(data.get(SAVED_LAYOUTS_KEY) ?? '[]')).toEqual([]);
  });
});
