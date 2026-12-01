/**
 * View › Panel sizes… (WCAG 2.2 2.5.7): the size of each panel in per cent, typed or stepped with
 * the arrow keys, for anyone who cannot or would rather not drag a splitter.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { DEFAULT_PANEL_SIZES, PANEL_LIMITS, panelSizesProblem, type PanelSizes } from './panel-sizes';

const FIELDS: { key: keyof PanelSizes; label: string }[] = [
  { key: 'tree', label: 'Project tree width (% of the window)' },
  { key: 'properties', label: 'Properties width (% of the window)' },
  { key: 'bottom', label: 'Bottom panel height (% of the work area)' },
];

interface PanelSizesProps {
  open: boolean;
  /** The sizes the panels have now. */
  current(): PanelSizes;
  onApply(sizes: PanelSizes): void;
  onClose(): void;
}

export function PanelSizesDialog(p: PanelSizesProps): React.JSX.Element | null {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (d === null) return;
    if (p.open && !d.open) d.showModal();
    if (!p.open && d.open) d.close();
  }, [p.open]);
  if (!p.open) return null;
  return (
    <dialog
      ref={ref}
      className="tw-dialog"
      aria-labelledby={titleId}
      onClose={p.onClose}
      data-testid="tw-panel-sizes-dialog"
    >
      <h2 id={titleId} className="tw-dialog-title">
        Panel sizes
      </h2>
      <PanelSizesForm {...p} />
    </dialog>
  );
}

/** The fields, mounted with the open dialog so they start from the sizes the panels have now. */
function PanelSizesForm(p: PanelSizesProps): React.JSX.Element {
  const [sizes, setSizes] = useState<PanelSizes>(() => p.current());
  const problem = panelSizesProblem(sizes);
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
      {FIELDS.map((f, i) => (
        <label key={f.key} className="tw-field">
          <span>{f.label}</span>
          <input
            type="number"
            autoFocus={i === 0}
            min={PANEL_LIMITS[f.key].min}
            max={PANEL_LIMITS[f.key].max}
            step={1}
            value={Number.isFinite(sizes[f.key]) ? sizes[f.key] : ''}
            aria-invalid={problem !== null}
            data-testid={`tw-panel-size-${f.key}`}
            onChange={(e) =>
              setSizes({ ...sizes, [f.key]: e.target.value === '' ? Number.NaN : Number(e.target.value) })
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
        <button type="button" onClick={() => setSizes({ ...DEFAULT_PANEL_SIZES })}>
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
