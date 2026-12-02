/**
 * A dock of the frame (UI-06, decision D-27): its one panel under a heading, or several as tabs
 * (the WAI-ARIA tabs pattern: Left, Right, Home and End move between them), and a button that
 * opens View › Panels… to arrange them.
 */
import { useRef, type KeyboardEvent } from 'react';
import { DOCKS, panelTitle, type Dock, type DockLayout, type PanelId } from './layout';

export function DockView(p: {
  dock: Dock;
  layout: DockLayout;
  render(panel: PanelId): React.ReactNode;
  onFront(panel: PanelId): void;
  onArrange(): void;
}): React.JSX.Element {
  const panels = p.layout.docks[p.dock];
  const front = p.layout.front[p.dock] ?? panels[0] ?? null;
  const tabs = useRef(new Map<PanelId, HTMLButtonElement | null>());
  const dockTitle = DOCKS.find((d) => d.id === p.dock)?.title ?? p.dock;
  const onKey = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const n = panels.length;
    const to =
      e.key === 'ArrowRight' || e.key === 'ArrowDown'
        ? (i + 1) % n
        : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
          ? (i - 1 + n) % n
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? n - 1
              : null;
    if (to === null) return;
    e.preventDefault();
    const id = panels[to] as PanelId;
    p.onFront(id);
    tabs.current.get(id)?.focus();
  };
  return (
    <div className="tw-dock" data-dock={p.dock} data-testid={`tw-dock-${p.dock}`}>
      <div className="tw-dock-head">
        {panels.length === 1 && front !== null ? (
          <h2 className="tw-pane-title">{panelTitle(front)}</h2>
        ) : (
          <div role="tablist" aria-label={dockTitle} className="tw-tabs">
            {panels.map((id, i) => (
              <button
                key={id}
                ref={(el) => {
                  tabs.current.set(id, el);
                }}
                type="button"
                role="tab"
                id={`tw-dock-tab-${id}`}
                aria-selected={id === front}
                aria-controls={`tw-dock-panel-${p.dock}`}
                tabIndex={id === front ? 0 : -1}
                className="tw-tab"
                onClick={() => p.onFront(id)}
                onKeyDown={(e) => onKey(e, i)}
              >
                {panelTitle(id)}
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          className="tw-dock-arrange"
          aria-label={`Arrange panels (${dockTitle.toLowerCase()})`}
          title="Arrange panels…"
          data-testid={`tw-dock-arrange-${p.dock}`}
          onClick={p.onArrange}
        >
          ⋯
        </button>
      </div>
      {panels.length > 1 && front !== null ? (
        <div
          role="tabpanel"
          id={`tw-dock-panel-${p.dock}`}
          aria-labelledby={`tw-dock-tab-${front}`}
          className="tw-tabpanel"
          data-panel={front}
        >
          {p.render(front)}
        </div>
      ) : (
        <div className="tw-tabpanel" data-panel={front ?? ''}>
          {front !== null && p.render(front)}
        </div>
      )}
    </div>
  );
}
