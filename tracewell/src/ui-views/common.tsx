/** Small building blocks shared by the views: modal frame, badges, reason prompt, downloads. */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type {
  ColumnId,
  ColumnRole,
  Confidence,
  DatasetId,
  Detection,
  EngineErrorData,
  LogicalType,
  RowId,
  Severity,
} from '@tw/model';
import { ReasonDialog, errorText, msg, t, useT, useWorkbench } from '@tw/ui-shell';
import { gotoRow } from './store';
import { TID } from './testids';

/** Opens a dataset's grid at a row, with the cell of `columnId` selected when one is given. */
export function showCell(datasetId: DatasetId, rowId: RowId, columnId: ColumnId | null): void {
  const s = useWorkbench.getState();
  const ds = s.project?.datasets.find((d) => d.id === datasetId);
  s.openTab({ id: `data-${datasetId}`, kind: 'data', title: ds?.name ?? datasetId, datasetId });
  gotoRow(datasetId, rowId, columnId ?? undefined);
  if (columnId !== null) s.select({ kind: 'cell', datasetId, rowId, columnId });
}

/**
 * A table that scrolls sideways when the view is narrow, its figures kept whole; it takes the focus
 * so that the keyboard can scroll it (WCAG 2.1.1).
 */
export function Scroller(p: { label: string; children: ReactNode }): React.JSX.Element {
  return (
    <div className="tw-table-scroll" role="region" aria-label={p.label} tabIndex={0}>
      {p.children}
    </div>
  );
}

/** A native modal dialog: focus is trapped, Escape closes it, and it sits above everything else. */
export function Modal(p: {
  title: string;
  testId?: string;
  wide?: boolean;
  onClose(): void;
  children: ReactNode;
  actions?: ReactNode;
}): React.JSX.Element {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (d !== null && !d.open) d.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className={`tw-dialog${p.wide === true ? ' tw-dialog-wide' : ''}`}
      aria-labelledby={titleId}
      data-testid={p.testId}
      onCancel={(e) => {
        e.preventDefault();
        p.onClose();
      }}
    >
      <h2 id={titleId} className="tw-dialog-title">
        {p.title}
      </h2>
      <div className="tw-dialog-body">{p.children}</div>
      {p.actions !== undefined && <div className="tw-dialog-actions">{p.actions}</div>}
    </dialog>
  );
}

export function AssumedBadge(p: { title?: string }): React.JSX.Element {
  const t = useT();
  return (
    <span
      className="tw-badge tw-badge-assumed"
      data-testid={TID.assumed}
      title={p.title ?? t('Assumed: check this value')}
    >
      {t('assumed')}
    </span>
  );
}

/** The logical types' names, in English; translated where they are shown. */
export const TYPE_TEXT: Readonly<Record<LogicalType, string>> = {
  string: msg('string'),
  integer: msg('integer'),
  number: msg('number'),
  boolean: msg('boolean'),
  date: msg('date'),
  datetime: msg('datetime'),
  geometry: msg('geometry'),
};

/** The column roles' names, in English; translated where they are shown. */
export const COLUMN_ROLE_TEXT: Readonly<Record<ColumnRole, string>> = {
  measure: msg('measure'),
  id: msg('id'),
  time: msg('time'),
  latitude: msg('latitude'),
  longitude: msg('longitude'),
  easting: msg('easting'),
  northing: msg('northing'),
  geometry: msg('geometry'),
  unit: msg('unit'),
  text: msg('text'),
  quality: msg('quality'),
};

export const CONFIDENCE_TEXT: Readonly<Record<Confidence, string>> = {
  high: msg('high'),
  medium: msg('medium'),
  low: msg('low'),
};

const SEVERITY_TEXT: Readonly<Record<Severity, string>> = {
  error: msg('Error'),
  warning: msg('Warning'),
  note: msg('Note'),
};

export function ConfidenceBadge(p: { confidence: Confidence }): React.JSX.Element {
  const t = useT();
  return <span className={`tw-badge tw-conf-${p.confidence}`}>{t(CONFIDENCE_TEXT[p.confidence])}</span>;
}

export function SeverityBadge(p: { severity: Severity }): React.JSX.Element {
  const t = useT();
  const label = t(SEVERITY_TEXT[p.severity]);
  return (
    <span className={`tw-sev tw-sev-${p.severity}`}>
      <span className="tw-sev-dot" aria-hidden="true" />
      {label}
    </span>
  );
}

/** A detection's value with its confidence, how it was found, and the assumed badge when it applies. */
export function DetectionValue(p: { d: Detection<unknown>; format?: (v: unknown) => string }): React.JSX.Element {
  const t = useT();
  const text = (p.format ?? display)(p.d.value);
  return (
    <span className="tw-detection" title={p.d.evidence}>
      <span className="tw-detection-value">{text}</span>
      {p.d.source === 'user' ? (
        <span className="tw-badge tw-badge-user">{t('set by user')}</span>
      ) : (
        <ConfidenceBadge confidence={p.d.confidence} />
      )}
      {p.d.assumed && <AssumedBadge title={p.d.evidence} />}
    </span>
  );
}

export function display(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (v === '\t') return t('Tab');
  if (Array.isArray(v))
    return v.length === 0
      ? t('none')
      : v.map((x) => (x === '' ? t('(empty)') : x === null ? '—' : String(x))).join(', ');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

export function ErrorNote(p: { error: EngineErrorData | null | undefined }): React.JSX.Element | null {
  const tr = useT();
  if (p.error === null || p.error === undefined) return null;
  return (
    <div className="tw-error-note" role="alert">
      <strong>{errorText(p.error, tr).message}</strong>
      <div>{errorText(p.error, tr).fix}</div>
    </div>
  );
}

/** A reason prompt for this view: render `element`, then `await ask(title)` gives the reason or null. */
export function useReasonPrompt(): {
  element: React.JSX.Element;
  ask(title: string, suggestion?: string): Promise<string | null>;
} {
  const [req, setReq] = useState<{ title: string; suggestion?: string; resolve(r: string | null): void } | null>(null);
  const ask = useCallback(
    (title: string, suggestion?: string) =>
      new Promise<string | null>((resolve) =>
        setReq(suggestion === undefined ? { title, resolve } : { title, suggestion, resolve }),
      ),
    [],
  );
  const element = (
    <ReasonDialog
      open={req !== null}
      title={req?.title ?? ''}
      {...(req?.suggestion === undefined ? {} : { suggestion: req.suggestion })}
      onSubmit={(r) => {
        req?.resolve(r);
        setReq(null);
      }}
      onCancel={() => {
        req?.resolve(null);
        setReq(null);
      }}
    />
  );
  return { element, ask };
}

/** Offers bytes as a file download, entirely in the browser. */
export function downloadBytes(bytes: Uint8Array, fileName: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([bytes.slice()], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function Progress(p: { done: number; total?: number; label: string }): React.JSX.Element {
  const t = useT();
  const pct = p.total === undefined || p.total === 0 ? undefined : Math.min(100, Math.round((p.done / p.total) * 100));
  return (
    <div className="tw-progress-wrap">
      <progress className="tw-progress" max={100} value={pct} aria-label={p.label} />
      <span className="tw-progress-text">
        {pct === undefined ? p.label : t('{label} {percent}%', { label: p.label, percent: pct })}
      </span>
    </div>
  );
}
