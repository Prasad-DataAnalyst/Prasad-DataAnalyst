/** Dialogs and banners shared by every view. */
import { useEffect, useId, useRef, useState } from 'react';
import { MIN_REASON_LENGTH, type EngineErrorData } from '@tw/model';
import { LIBRARIES, LICENCE_TEXTS_FILE, SBOM_FILE } from './licences';

/** Counts non-space characters, the same measure the engine uses to enforce reasons. */
export function reasonLength(text: string): number {
  return text.replace(/\s/g, '').length;
}

interface ReasonRequest {
  title: string;
  suggestion?: string;
  onSubmit(reason: string): void;
  onCancel(): void;
}

export function ReasonDialog(p: ReasonRequest & { open: boolean }): React.JSX.Element | null {
  if (!p.open) return null;
  // Mounted afresh for each request, so the field starts from the suggestion before it is shown,
  // never with the reason given the time before (a reset after showing it lost what was typed).
  return (
    <OpenReasonDialog
      key={`${p.title}\n${p.suggestion ?? ''}`}
      title={p.title}
      {...(p.suggestion === undefined ? {} : { suggestion: p.suggestion })}
      onSubmit={p.onSubmit}
      onCancel={p.onCancel}
    />
  );
}

function OpenReasonDialog(p: ReasonRequest): React.JSX.Element {
  const [text, setText] = useState(p.suggestion ?? '');
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const hintId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (dialog !== null && !dialog.open) dialog.showModal();
  }, []);

  const valid = reasonLength(text) >= MIN_REASON_LENGTH;
  return (
    <dialog
      ref={ref}
      className="tw-dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        p.onCancel();
      }}
    >
      <form
        method="dialog"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) p.onSubmit(text.trim());
        }}
      >
        <h2 id={titleId} className="tw-dialog-title">
          {p.title}
        </h2>
        <label className="tw-field">
          <span>Reason (recorded in the audit log)</span>
          <textarea
            autoFocus
            rows={3}
            data-testid="tw-reason-input"
            value={text}
            aria-describedby={hintId}
            aria-invalid={!valid}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <p id={hintId} className="tw-hint">
          At least {MIN_REASON_LENGTH} characters. Everyone who reviews this project will see it.
        </p>
        <div className="tw-dialog-actions">
          <button type="button" onClick={p.onCancel}>
            Cancel
          </button>
          <button type="submit" className="tw-primary" disabled={!valid}>
            Record
          </button>
        </div>
      </form>
    </dialog>
  );
}

/** What went wrong and how to fix it (UI-07), straight from the engine error. */
export function ErrorBanner(p: { error: EngineErrorData | null; onDismiss(): void }): React.JSX.Element | null {
  if (p.error === null) return null;
  return (
    <div className="tw-error-banner" role="alert">
      <div>
        <strong>{p.error.message}</strong>
        <div>{p.error.fix}</div>
      </div>
      <button type="button" aria-label="Dismiss message" onClick={p.onDismiss}>
        ×
      </button>
    </div>
  );
}

/**
 * The software bill of materials and the licence texts that ship beside the app (NFR-08). Both
 * download rather than open, so following a link never leaves the workbench.
 */
export function SbomLinks(): React.JSX.Element {
  return (
    <p>
      The{' '}
      <a href={SBOM_FILE} download data-testid="tw-sbom-link">
        software bill of materials
      </a>{' '}
      (CycloneDX) lists every open-source component in this edition with its version, licence and checksum, and the{' '}
      <a href={LICENCE_TEXTS_FILE} download data-testid="tw-licence-texts-link">
        licence texts
      </a>{' '}
      give each licence in full.
    </p>
  );
}

export function AboutDialog(p: {
  open: boolean;
  owner: string;
  appVersion: string;
  edition: 'lite' | 'desktop';
  onClose(): void;
}): React.JSX.Element | null {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (p.open && !dialog.open) dialog.showModal();
    if (!p.open && dialog.open) dialog.close();
  }, [p.open]);
  if (!p.open) return null;
  return (
    <dialog ref={ref} className="tw-dialog" aria-labelledby={titleId} onClose={p.onClose}>
      <h2 id={titleId} className="tw-dialog-title">
        About Tracewell
      </h2>
      <p>
        Tracewell Data Workbench {p.appVersion} ({p.edition === 'lite' ? 'Lite edition' : 'Desktop edition'})
      </p>
      <p>
        Release label: <strong>prototype</strong>. Results are verified by the built-in checks and read-back, but this
        release has not yet been validated against field data.
      </p>
      <p>Author and owner: {p.owner}</p>
      <p>Works offline. Your data never leaves this computer.</p>
      <h3>Open-source licences</h3>
      <ul className="tw-licences">
        {LIBRARIES.map((l) => (
          <li key={l.name}>
            {l.name} — {l.licence}
          </li>
        ))}
      </ul>
      <SbomLinks />
      <div className="tw-dialog-actions">
        <button type="button" className="tw-primary" autoFocus onClick={p.onClose}>
          Close
        </button>
      </div>
    </dialog>
  );
}
