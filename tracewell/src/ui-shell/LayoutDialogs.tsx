/**
 * The View menu's layout dialogs (UI-06, decision D-27): Panels… puts each panel in a dock or hides
 * it, Panel sizes… sizes the docks in per cent, and Layouts… saves the layout under a name and
 * applies or deletes saved ones. Everything they do is done without dragging (WCAG 2.2 2.5.7).
 */
import { useEffect, useId, useRef, useState } from 'react';
import {
  DOCKS,
  PANELS,
  PANEL_LIMITS,
  DEFAULT_LAYOUT,
  defaultLayout,
  dockOf,
  layoutNameProblem,
  panelSizesProblem,
  type Dock,
  type DockLayout,
  type PanelId,
  type PanelSizes,
  type SavedLayout,
} from './layout';

/** Shows a dialog as a modal while `open`, and closes it when not. */
function useModal(open: boolean) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d === null) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return ref;
}

function Modal(p: {
  open: boolean;
  title: string;
  testId: string;
  onClose(): void;
  children: React.ReactNode;
}): React.JSX.Element | null {
  const ref = useModal(p.open);
  const titleId = useId();
  if (!p.open) return null;
  return (
    <dialog ref={ref} className="tw-dialog" aria-labelledby={titleId} onClose={p.onClose} data-testid={p.testId}>
      <h2 id={titleId} className="tw-dialog-title">
        {p.title}
      </h2>
      {p.children}
    </dialog>
  );
}

// -------------------------------------------------------------------------------------------------
// Panels…

type Places = Record<PanelId, Dock | null>;

function placesOf(layout: DockLayout): Places {
  return Object.fromEntries(PANELS.map((p) => [p.id, dockOf(layout, p.id)])) as Places;
}

export function PanelsDialog(p: {
  open: boolean;
  layout: DockLayout;
  onApply(places: Places): void;
  onClose(): void;
}): React.JSX.Element | null {
  return (
    <Modal open={p.open} title="Panels" testId="tw-panels-dialog" onClose={p.onClose}>
      <PanelsForm {...p} />
    </Modal>
  );
}

/** The form, mounted with the open dialog so it starts from where the panels are now. */
function PanelsForm(p: { layout: DockLayout; onApply(places: Places): void; onClose(): void }): React.JSX.Element {
  const [places, setPlaces] = useState<Places>(() => placesOf(p.layout));
  return (
    <form
      method="dialog"
      onSubmit={(e) => {
        e.preventDefault();
        p.onApply(places);
        p.onClose();
      }}
    >
      <table className="tw-table">
        <thead>
          <tr>
            <th scope="col">Panel</th>
            <th scope="col">Place</th>
          </tr>
        </thead>
        <tbody>
          {PANELS.map((panel, i) => (
            <tr key={panel.id}>
              <th scope="row">{panel.title}</th>
              <td>
                <select
                  autoFocus={i === 0}
                  aria-label={`Place of the ${panel.title} panel`}
                  data-testid={`tw-panel-place-${panel.id}`}
                  value={places[panel.id] ?? 'hidden'}
                  onChange={(e) =>
                    setPlaces({ ...places, [panel.id]: e.target.value === 'hidden' ? null : (e.target.value as Dock) })
                  }
                >
                  {DOCKS.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.title}
                    </option>
                  ))}
                  <option value="hidden">Hidden</option>
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="tw-hint">
        A dock with more than one panel shows them as tabs, and an empty dock takes no room. A hidden panel comes back
        from the View menu.
      </p>
      <div className="tw-dialog-actions">
        <button type="button" onClick={() => setPlaces(placesOf(DEFAULT_LAYOUT as DockLayout))}>
          Default places
        </button>
        <button type="button" onClick={p.onClose}>
          Cancel
        </button>
        <button type="submit" className="tw-primary" data-testid="tw-panels-apply">
          Apply
        </button>
      </div>
    </form>
  );
}

// -------------------------------------------------------------------------------------------------
// Panel sizes…

const SIZE_FIELDS: { dock: Dock; label: string }[] = [
  { dock: 'left', label: 'Left dock width (% of the window)' },
  { dock: 'right', label: 'Right dock width (% of the window)' },
  { dock: 'bottom', label: 'Bottom dock height (% of the work area)' },
];

export function PanelSizesDialog(p: {
  open: boolean;
  /** The sizes the docks have now. */
  current(): PanelSizes;
  inUse: Readonly<Record<Dock, boolean>>;
  onApply(sizes: PanelSizes): void;
  onClose(): void;
}): React.JSX.Element | null {
  return (
    <Modal open={p.open} title="Panel sizes" testId="tw-panel-sizes-dialog" onClose={p.onClose}>
      <PanelSizesForm {...p} />
    </Modal>
  );
}

function PanelSizesForm(p: {
  current(): PanelSizes;
  inUse: Readonly<Record<Dock, boolean>>;
  onApply(sizes: PanelSizes): void;
  onClose(): void;
}): React.JSX.Element {
  const [sizes, setSizes] = useState<PanelSizes>(() => p.current());
  const problem = panelSizesProblem(sizes, p.inUse);
  const fields = SIZE_FIELDS.filter((f) => p.inUse[f.dock]);
  return (
    <form
      method="dialog"
      onSubmit={(e) => {
        e.preventDefault();
        if (problem !== null) return;
        p.onApply(sizes);
        p.onClose();
      }}
    >
      {fields.length === 0 && <p className="tw-muted">No dock holds a panel, so the views take all the room.</p>}
      {fields.map((f, i) => (
        <label key={f.dock} className="tw-field">
          <span>{f.label}</span>
          <input
            type="number"
            autoFocus={i === 0}
            min={PANEL_LIMITS[f.dock].min}
            max={PANEL_LIMITS[f.dock].max}
            step={1}
            value={Number.isFinite(sizes[f.dock]) ? sizes[f.dock] : ''}
            aria-invalid={problem !== null}
            data-testid={`tw-panel-size-${f.dock}`}
            onChange={(e) =>
              setSizes({ ...sizes, [f.dock]: e.target.value === '' ? Number.NaN : Number(e.target.value) })
            }
          />
        </label>
      ))}
      {problem !== null && (
        <p className="tw-error-note" role="alert">
          {problem}
        </p>
      )}
      <div className="tw-dialog-actions">
        <button type="button" onClick={() => setSizes({ ...DEFAULT_LAYOUT.sizes })}>
          Default sizes
        </button>
        <button type="button" onClick={p.onClose}>
          Cancel
        </button>
        <button type="submit" className="tw-primary" disabled={problem !== null} data-testid="tw-panel-sizes-apply">
          Apply
        </button>
      </div>
    </form>
  );
}

// -------------------------------------------------------------------------------------------------
// Layouts…

export function LayoutsDialog(p: {
  open: boolean;
  saved: readonly SavedLayout[];
  onSave(name: string): void;
  onApply(layout: DockLayout): void;
  onDelete(name: string): void;
  onClose(): void;
}): React.JSX.Element | null {
  return (
    <Modal open={p.open} title="Layouts" testId="tw-layouts-dialog" onClose={p.onClose}>
      <LayoutsForm {...p} />
    </Modal>
  );
}

function LayoutsForm(p: {
  saved: readonly SavedLayout[];
  onSave(name: string): void;
  onApply(layout: DockLayout): void;
  onDelete(name: string): void;
  onClose(): void;
}): React.JSX.Element {
  const [name, setName] = useState('');
  const [said, setSaid] = useState('');
  const hintId = useId();
  const problem = name.trim() === '' ? null : layoutNameProblem(name);
  const replaces = p.saved.find((s) => s.name.trim().toLowerCase() === name.trim().toLowerCase());
  return (
    <>
      <h3 className="tw-dialog-subtitle">Saved layouts</h3>
      {p.saved.length === 0 ? (
        <p className="tw-muted">No layout has been saved yet.</p>
      ) : (
        <ul className="tw-layout-list" data-testid="tw-layout-list">
          {p.saved.map((s) => (
            <li key={s.name}>
              <span className="tw-layout-name">{s.name}</span>
              <button
                type="button"
                aria-label={`Apply the layout ${s.name}`}
                onClick={() => {
                  p.onApply(s.layout);
                  p.onClose();
                }}
              >
                Apply
              </button>
              <button
                type="button"
                aria-label={`Delete the layout ${s.name}`}
                onClick={() => {
                  p.onDelete(s.name);
                  setSaid(`The layout ${s.name} was deleted.`);
                }}
              >
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        method="dialog"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim() === '' || problem !== null) return;
          p.onSave(name);
          setSaid(`The current layout was saved as ${name.trim()}.`);
          setName('');
        }}
      >
        <label className="tw-field">
          <span>Save the current layout as</span>
          <input
            autoFocus
            value={name}
            maxLength={80}
            aria-invalid={problem !== null}
            aria-describedby={hintId}
            data-testid="tw-layout-name"
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <p id={hintId} className="tw-hint">
          {problem ??
            (replaces === undefined
              ? 'A layout keeps where each panel is docked and how large each dock is.'
              : `Replaces the saved layout ${replaces.name}.`)}
        </p>
        <p role="status" className="tw-muted" data-testid="tw-layouts-status">
          {said}
        </p>
        <div className="tw-dialog-actions">
          <button
            type="button"
            onClick={() => {
              p.onApply(defaultLayout());
              p.onClose();
            }}
          >
            Default layout
          </button>
          <button type="button" onClick={p.onClose}>
            Close
          </button>
          <button
            type="submit"
            className="tw-primary"
            disabled={name.trim() === '' || problem !== null}
            data-testid="tw-layout-save"
          >
            Save
          </button>
        </div>
      </form>
    </>
  );
}
