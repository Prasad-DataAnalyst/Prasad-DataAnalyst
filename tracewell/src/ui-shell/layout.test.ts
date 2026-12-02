import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LAYOUT,
  DEFAULT_PANEL_SIZES,
  arrangePanels,
  defaultLayout,
  deleteLayout,
  dockOf,
  docksInUse,
  hidePanel,
  layoutNameProblem,
  movePanel,
  panelLayouts,
  panelSizesOf,
  panelSizesProblem,
  readLayout,
  readSavedLayouts,
  saveLayout,
  showPanel,
} from './layout';

const ALL = { left: true, right: true, bottom: true };

describe('docking', () => {
  it('starts with the project on the left, properties on the right and the rest below', () => {
    const l = defaultLayout();
    expect(l.docks).toEqual({ left: ['project'], right: ['properties'], bottom: ['issues', 'log', 'jobs'] });
    expect(l.front).toEqual({ left: 'project', right: 'properties', bottom: 'issues' });
    expect(dockOf(l, 'log')).toBe('bottom');
    // A copy: changing it leaves the default as it was.
    l.docks.left.push('jobs');
    expect(DEFAULT_LAYOUT.docks.left).toEqual(['project']);
  });

  it('moves a panel to the end of another dock, in front, and fills the gap it leaves', () => {
    const l = movePanel(defaultLayout(), 'properties', 'left');
    expect(l.docks.left).toEqual(['project', 'properties']);
    expect(l.front.left).toBe('properties');
    expect(l.docks.right).toEqual([]);
    expect(l.front.right).toBeNull();
    expect(docksInUse(l)).toEqual({ left: true, right: false, bottom: true });
    // Moving the panel in front of a dock brings the next one forward.
    const m = movePanel(defaultLayout(), 'issues', 'right');
    expect(m.front.bottom).toBe('log');
    expect(m.docks.right).toEqual(['properties', 'issues']);
  });

  it('hides a panel and shows it again in front, back in its own dock when it was hidden', () => {
    const hidden = hidePanel(defaultLayout(), 'log');
    expect(hidden.docks.bottom).toEqual(['issues', 'jobs']);
    expect(dockOf(hidden, 'log')).toBeNull();
    const shown = showPanel(hidden, 'log');
    expect(shown.docks.bottom).toEqual(['issues', 'jobs', 'log']);
    expect(shown.front.bottom).toBe('log');
    const brought = showPanel(defaultLayout(), 'jobs');
    expect(brought.docks.bottom).toEqual(['issues', 'log', 'jobs']);
    expect(brought.front.bottom).toBe('jobs');
    // A panel already in front is left alone.
    const l = defaultLayout();
    expect(showPanel(l, 'project')).toBe(l);
  });

  it('arranges every panel at once, keeping the places of those that stay', () => {
    const l = arrangePanels(defaultLayout(), {
      project: 'left',
      properties: 'bottom',
      issues: 'bottom',
      log: null,
      jobs: 'right',
    });
    expect(l.docks).toEqual({ left: ['project'], right: ['jobs'], bottom: ['issues', 'properties'] });
    expect(l.front).toEqual({ left: 'project', right: 'jobs', bottom: 'properties' });
  });
});

describe('dock sizes', () => {
  it('accepts the defaults and lays them out across and down', () => {
    expect(panelSizesProblem(DEFAULT_PANEL_SIZES, ALL)).toBeNull();
    expect(panelLayouts(DEFAULT_PANEL_SIZES, ALL)).toEqual({
      across: { left: 18, centre: 60, right: 22 },
      down: { workbench: 72, bottom: 28 },
    });
  });

  it('refuses a size outside its range or side docks that leave the views less than 30 per cent', () => {
    expect(panelSizesProblem({ left: 5, right: 22, bottom: 28 }, ALL)).toBe(
      'The left dock takes between 10 and 40 per cent.',
    );
    expect(panelSizesProblem({ left: 18, right: 22, bottom: Number.NaN }, ALL)).toBe(
      'The bottom dock takes between 10 and 70 per cent.',
    );
    expect(panelSizesProblem({ left: 35, right: 36, bottom: 28 }, ALL)).toBe(
      'The left and right docks together take at most 70 per cent of the width, so the views keep 30.',
    );
  });

  it('only sizes the docks in use, and gives the views the room of an empty one', () => {
    const inUse = { left: true, right: false, bottom: false };
    expect(panelSizesProblem({ left: 40, right: 99, bottom: 0 }, inUse)).toBeNull();
    expect(panelLayouts({ left: 40, right: 22, bottom: 28 }, inUse)).toEqual({
      across: { left: 40, centre: 60 },
      down: { workbench: 100 },
    });
  });

  it('reads the groups’ layouts back as whole per cents, keeping the size of a dock not in use', () => {
    expect(panelSizesOf({ left: 24.6, centre: 75.4 }, { workbench: 64.9, bottom: 35.1 }, DEFAULT_PANEL_SIZES)).toEqual({
      left: 25,
      right: 22,
      bottom: 35,
    });
  });
});

describe('stored layouts', () => {
  it('reads a layout back made sound: unknown panels, doubles and bad fronts and sizes put right', () => {
    expect(
      readLayout({
        docks: { left: ['project', 'nonsense', 'log'], right: ['log', 'properties'], bottom: 'issues' },
        front: { left: 'jobs', right: 'properties' },
        sizes: { left: 90, right: 'wide', bottom: 5 },
      }),
    ).toEqual({
      docks: { left: ['project', 'log'], right: ['properties'], bottom: [] },
      front: { left: 'project', right: 'properties', bottom: null },
      sizes: { left: 40, right: 22, bottom: 10 },
    });
    expect(readLayout('nope')).toEqual(defaultLayout());
    expect(readLayout({ docks: null })).toEqual(defaultLayout());
    // Side docks that would leave the views too little go back to their defaults.
    expect(readLayout({ docks: DEFAULT_LAYOUT.docks, sizes: { left: 40, right: 40, bottom: 28 } }).sizes).toEqual(
      DEFAULT_PANEL_SIZES,
    );
  });

  it('saves layouts by name, replacing one of the same name, and deletes them', () => {
    expect(layoutNameProblem('  ')).toBe('Name the layout.');
    expect(layoutNameProblem('x'.repeat(41))).toBe("A layout's name is at most 40 characters.");
    expect(layoutNameProblem(' Review ')).toBeNull();
    const review = movePanel(defaultLayout(), 'properties', 'left');
    let saved = saveLayout([], ' Review ', review);
    saved = saveLayout(saved, 'Wide', defaultLayout());
    expect(saved.map((s) => s.name)).toEqual(['Review', 'Wide']);
    saved = saveLayout(saved, 'review', defaultLayout());
    expect(saved.map((s) => s.name)).toEqual(['review', 'Wide']);
    expect(saved[0]?.layout).toEqual(defaultLayout());
    expect(deleteLayout(saved, 'WIDE').map((s) => s.name)).toEqual(['review']);
  });

  it('reads saved layouts back, skipping what is not one', () => {
    const stored = [
      { name: 'Review', layout: movePanel(defaultLayout(), 'properties', 'left') },
      { name: '', layout: defaultLayout() },
      { name: 'Broken', layout: 'not a layout' },
      'nonsense',
      { name: 'REVIEW', layout: defaultLayout() },
    ];
    const read = readSavedLayouts(stored);
    expect(read.map((s) => s.name)).toEqual(['REVIEW', 'Broken']);
    expect(read[1]?.layout).toEqual(defaultLayout());
    expect(readSavedLayouts({})).toEqual([]);
  });
});
