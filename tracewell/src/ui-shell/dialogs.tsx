/** Dialogs and banners shared by every view. */
import { useEffect, useId, useRef, useState } from 'react';
import { MIN_REASON_LENGTH, type EngineErrorData } from '@tw/model';
import { errorText } from './i18n';
import { LIBRARIES, LICENCE_TEXTS_FILE, SBOM_FILE } from './licences';
import { richText } from './rich';
import { useT } from './store';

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
  const t = useT();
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
          <span>{t('Reason (recorded in the audit log)')}</span>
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
          {t('At least {count} characters. Everyone who reviews this project will see it.', {
            count: MIN_REASON_LENGTH,
          })}
        </p>
        <div className="tw-dialog-actions">
          <button type="button" onClick={p.onCancel}>
            {t('Cancel')}
          </button>
          <button type="submit" className="tw-primary" disabled={!valid}>
            {t('Record')}
          </button>
        </div>
      </form>
    </dialog>
  );
}

/** What went wrong and how to fix it (UI-07), straight from the engine error. */
export function ErrorBanner(p: { error: EngineErrorData | null; onDismiss(): void }): React.JSX.Element | null {
  const t = useT();
  if (p.error === null) return null;
  return (
    <div className="tw-error-banner" role="alert">
      <div>
        <strong>{errorText(p.error, t).message}</strong>
        <div>{errorText(p.error, t).fix}</div>
      </div>
      <button type="button" aria-label={t('Dismiss message')} onClick={p.onDismiss}>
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
  const t = useT();
  return (
    <p>
      {richText(
        t(
          'The <sbom>software bill of materials</sbom> (CycloneDX) lists every open-source component in this edition with its version, licence and checksum, and the <texts>licence texts</texts> give each licence in full.',
        ),
        {
          sbom: (inner) => (
            <a href={SBOM_FILE} download data-testid="tw-sbom-link">
              {inner}
            </a>
          ),
          texts: (inner) => (
            <a href={LICENCE_TEXTS_FILE} download data-testid="tw-licence-texts-link">
              {inner}
            </a>
          ),
        },
      )}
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
  const t = useT();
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
        {t('About Tracewell')}
      </h2>
      <p>
        {t('Tracewell Data Workbench {version} ({edition})', {
          version: p.appVersion,
          edition: p.edition === 'lite' ? t('Lite edition') : t('Desktop edition'),
        })}
      </p>
      <p>
        {richText(
          t(
            'Release label: <b>prototype</b>. Results are verified by the built-in checks and read-back, but this release has not yet been validated against field data.',
          ),
          { b: (inner) => <strong>{inner}</strong> },
        )}
      </p>
      <p>{t('Author and owner: {owner}', { owner: p.owner })}</p>
      <p>{t('Works offline. Your data never leaves this computer.')}</p>
      <h3>{t('Open-source licences')}</h3>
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
          {t('Close')}
        </button>
      </div>
    </dialog>
  );
}
