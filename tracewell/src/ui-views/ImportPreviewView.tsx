/**
 * The import preview: what Tracewell detected in the file, how sure it is, and what it assumed,
 * before anything is imported. Reading settings and column interpretations can be changed here;
 * each change is recorded with a reason as a `detection.override` entry when the file is imported.
 */
import { useEffect, useMemo, useState } from 'react';
import type { EngineClient } from '@tw/engine-api';
import type {
  ColumnOverride,
  ColumnPlan,
  ColumnRole,
  Confidence,
  CsvOptions,
  DatasetSummary,
  FormatOptions,
  ImportPreview,
  LogicalType,
  TemplateApplied,
  TemplateId,
  UnitInfo,
  XlsxOptions,
} from '@tw/model';
import { formatCell, msg, richText, t, toErrorData, useT, useWorkbench, type CentreViewProps } from '@tw/ui-shell';
import {
  AssumedBadge,
  COLUMN_ROLE_TEXT,
  CONFIDENCE_TEXT,
  DetectionValue,
  TYPE_TEXT,
  display,
  formatBytes,
  useReasonPrompt,
} from './common';
import { attempt } from './hooks';
import { pendingImports } from './store';
import { TID } from './testids';

const TYPES: LogicalType[] = ['string', 'integer', 'number', 'boolean', 'date', 'datetime', 'geometry'];
const ROLES: ColumnRole[] = [
  'measure',
  'id',
  'time',
  'latitude',
  'longitude',
  'easting',
  'northing',
  'geometry',
  'unit',
  'text',
  'quality',
];
const ENCODINGS: CsvOptions['encoding'][] = ['utf-8', 'windows-1252', 'utf-16le', 'utf-16be'];
const DELIMITERS: { value: CsvOptions['delimiter']; label: string }[] = [
  { value: ',', label: msg('Comma ,') },
  { value: ';', label: msg('Semicolon ;') },
  { value: '\t', label: msg('Tab') },
  { value: '|', label: msg('Pipe |') },
];

type ColumnEdits = Record<string, Partial<Omit<ColumnOverride, 'columnId'>>>;

export function ImportPreviewView(p: CentreViewProps): React.JSX.Element {
  const t = useT();
  const pending = p.tab.previewId === undefined ? undefined : pendingImports.get(p.tab.previewId);
  if (pending === undefined) {
    return (
      <div className="tw-empty">
        {t('This import preview is no longer available. Choose File › Import file… again.')}
      </div>
    );
  }
  return (
    <Preview
      engine={p.engine}
      tabId={p.tab.id}
      previewId={p.tab.previewId as string}
      file={pending.file}
      initial={pending.preview}
    />
  );
}

function Preview(p: {
  engine: EngineClient;
  tabId: string;
  previewId: string;
  file: File;
  initial: ImportPreview;
}): React.JSX.Element {
  const t = useT();
  const { engine, file } = p;
  const [preview, setPreview] = useState(p.initial);
  const [options, setOptions] = useState<FormatOptions>(p.initial.sniff.options);
  const [edits, setEdits] = useState<ColumnEdits>({});
  const [name, setName] = useState(p.initial.fileName.replace(/\.[^.]+$/, ''));
  const [busy, setBusy] = useState<'preview' | 'import' | null>(null);
  // The mapping template: undefined lets the engine apply the one that fits; null applies none.
  const [templateChoice, setTemplateChoice] = useState<TemplateId | null | undefined>(undefined);
  // A fitting template the user chose not to apply, so it can be applied again.
  const [declined, setDeclined] = useState<TemplateApplied | null>(null);
  const [units, setUnits] = useState<UnitInfo[]>([]);
  const reason = useReasonPrompt();
  const readOnly = useWorkbench((s) => s.project?.readOnly === true);

  useEffect(() => {
    let live = true;
    engine.listUnits().then(
      (u) => live && setUnits(u),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [engine]);

  const detected = p.initial.sniff.options;
  const optionsChanged = JSON.stringify(options) !== JSON.stringify(detected);

  const resniff = async (
    next: FormatOptions,
    template: TemplateId | null | undefined,
  ): Promise<ImportPreview | null> => {
    setBusy('preview');
    const fresh = await attempt(() =>
      engine.sniff(
        { kind: 'blob', blob: file, name: file.name },
        { options: next, ...(template === undefined ? {} : { template }) },
      ),
    );
    setBusy(null);
    if (fresh !== null) {
      setPreview(fresh);
      setEdits({});
    }
    return fresh;
  };

  const changeOptions = async (next: FormatOptions) => {
    setOptions(next);
    await resniff(next, templateChoice);
  };

  const chooseTemplate = async (choice: TemplateId | null) => {
    const before = preview.template ?? null;
    if ((await resniff(options, choice)) === null) return;
    setTemplateChoice(choice);
    setDeclined(choice === null ? before : null);
  };

  const overrides: ColumnOverride[] = useMemo(
    () =>
      Object.entries(edits)
        .map(([columnId, e]) => ({ columnId, ...e }))
        .filter((o) => Object.keys(o).length > 1),
    [edits],
  );

  const runImport = async () => {
    const changed = optionsChanged || overrides.length > 0;
    let why: string | null = null;
    if (changed) {
      why = await reason.ask(t('Import with changed settings'), t('Settings checked against the file'));
      if (why === null) return;
    }
    setBusy('import');
    const store = useWorkbench.getState();
    try {
      store.showError(null);
      const handle = await engine.importFile(
        { kind: 'blob', blob: file, name: file.name },
        {
          name: name.trim() || p.initial.fileName,
          ...(optionsChanged ? { options } : {}),
          ...(overrides.length > 0 ? { columnOverrides: overrides } : {}),
          ...(why === null ? {} : { overrideReason: why }),
          // The template the preview shows, or none: the import applies exactly what was reviewed.
          template: preview.template?.id ?? null,
          // The plan the user reviewed: engines that execute plans import exactly this.
          preview,
        },
      );
      store.trackJob(handle, t('Import {file}', { file: file.name }));
      const ds = await engine.awaitJob<DatasetSummary>(handle);
      pendingImports.delete(p.previewId);
      const s = useWorkbench.getState();
      s.closeTab(p.tabId);
      s.openTab({ id: `data-${ds.id}`, kind: 'data', title: ds.name, datasetId: ds.id });
      s.select({ kind: 'dataset', datasetId: ds.id });
    } catch (e) {
      useWorkbench.getState().showError(toErrorData(e));
    } finally {
      setBusy(null);
    }
  };

  const columnValue = <K extends keyof Omit<ColumnOverride, 'columnId'>>(c: ColumnPlan, key: K): ColumnOverride[K] => {
    const edited = edits[c.id]?.[key];
    if (edited !== undefined) return edited as ColumnOverride[K];
    if (key === 'name') return c.name as ColumnOverride[K];
    const d = (c as unknown as Record<string, { value: unknown } | undefined>)[key];
    return d?.value as ColumnOverride[K];
  };
  const setColumn = (c: ColumnPlan, key: keyof Omit<ColumnOverride, 'columnId'>, value: unknown) =>
    setEdits((prev) => ({ ...prev, [c.id]: { ...prev[c.id], [key]: value } }));

  const sniff = preview.sniff;
  return (
    <div className="tw-view tw-import-view" data-testid={TID.importView}>
      <div className="tw-view-toolbar">
        <strong className="tw-view-title">{preview.fileName}</strong>
        <span className="tw-view-meta">
          {[
            sniff.format.toUpperCase(),
            formatBytes(preview.size),
            preview.estimatedRows === null
              ? null
              : t('about {count, plural, one {# row} other {# rows}}', { count: preview.estimatedRows }),
          ]
            .filter((x) => x !== null)
            .join(' · ')}
        </span>
        <span className="tw-toolbar-spacer" />
        <label className="tw-inline-field">
          {t('Dataset name')}
          <input value={name} onChange={(e) => setName(e.target.value)} aria-label={t('Dataset name')} />
        </label>
        <button
          type="button"
          className="tw-primary"
          data-testid={TID.importButton}
          disabled={busy !== null || readOnly}
          onClick={() => void runImport()}
        >
          {busy === 'import' ? t('Importing…') : t('Import')}
        </button>
      </div>
      {preview.template !== undefined && preview.template !== null && (
        <div className="tw-template-note" role="status" data-testid={TID.importTemplate}>
          <span>
            {richText(
              preview.template.overrides.length === 0
                ? t('Mapping template <b>{name}</b> applied: detection already reads every column as it says.', {
                    name: preview.template.name,
                  })
                : t(
                    "Mapping template <b>{name}</b> applied: it sets {count, plural, one {# column} other {# columns}} differently from detection. Each change is recorded in the audit log in the template's name.",
                    { name: preview.template.name, count: preview.template.overrides.length },
                  ),
              { b: (inner) => <strong>{inner}</strong> },
            )}
          </span>
          <button
            type="button"
            className="tw-link"
            data-testid={TID.importTemplateToggle}
            disabled={busy !== null}
            onClick={() => void chooseTemplate(null)}
          >
            {t("Don't apply")}
          </button>
        </div>
      )}
      {(preview.template === undefined || preview.template === null) && declined !== null && (
        <div className="tw-template-note" role="status" data-testid={TID.importTemplate}>
          <span>
            {richText(t('Mapping template <b>{name}</b> fits this file but is not applied.', { name: declined.name }), {
              b: (inner) => <strong>{inner}</strong>,
            })}
          </span>
          <button
            type="button"
            className="tw-link"
            data-testid={TID.importTemplateToggle}
            disabled={busy !== null}
            onClick={() => void chooseTemplate(declined.id)}
          >
            {t('Apply it')}
          </button>
        </div>
      )}
      {preview.exceedsBudget && (
        <div className="tw-warning-note" role="status">
          {t(
            "This file is larger than this edition's memory budget; only the first part will be imported (TW-IMP-006). The desktop edition imports all of it.",
          )}
        </div>
      )}
      <div className="tw-import-body">
        <section className="tw-section" aria-labelledby="imp-detect">
          <h3 id="imp-detect" className="tw-section-title">
            {t('How the file is read')}
          </h3>
          <table className="tw-table tw-kv-table">
            <tbody>
              {/* A CRS the file declares is shown once, as the preview's CRS, below. */}
              {Object.entries(sniff.detections)
                .filter(([property]) => property !== 'crs' || preview.crs === null)
                .map(([property, d]) => (
                  <tr key={property} data-testid={TID.detection(property)}>
                    <th scope="row">{label(property)}</th>
                    <td>
                      <DetectionValue
                        d={d}
                        {...(VALUE_TEXT[property] === undefined ? {} : { format: VALUE_TEXT[property] })}
                      />
                    </td>
                    <td className="tw-muted">{d.evidence}</td>
                  </tr>
                ))}
              {preview.crs !== null && (
                <tr data-testid={TID.detection('crs')}>
                  <th scope="row">{t('Coordinate reference system')}</th>
                  <td>
                    <DetectionValue d={preview.crs} format={(v) => (v as { code: string }).code} />
                  </td>
                  <td className="tw-muted">{preview.crs.evidence}</td>
                </tr>
              )}
            </tbody>
          </table>
          <SettingsEditor
            options={options}
            sniff={sniff}
            disabled={busy !== null}
            onChange={(o) => void changeOptions(o)}
          />
          {optionsChanged && (
            <p className="tw-hint">
              {t('Changed settings are recorded in the audit log, with your reason, when you import.')}{' '}
              <button type="button" className="tw-link" onClick={() => void changeOptions(detected)}>
                {t('Use the detected settings')}
              </button>
            </p>
          )}
        </section>

        {(preview.assumptions.length > 0 || sniff.notes.length > 0) && (
          <section className="tw-section" aria-labelledby="imp-assume">
            <h3 id="imp-assume" className="tw-section-title">
              {t('Assumptions and notes')}
            </h3>
            <ul className="tw-list">
              {preview.assumptions.map((a, i) => (
                <li key={`a${i}`}>
                  <AssumedBadge />{' '}
                  <strong>
                    {a.columnId === null
                      ? label(a.property)
                      : `${columnName(preview, a.columnId)}: ${label(a.property)}`}
                  </strong>{' '}
                  = {display(a.value)}{' '}
                  <span className="tw-muted">
                    ({t(CONFIDENCE_TEXT[a.confidence])}) {a.evidence}
                  </span>
                </li>
              ))}
              {sniff.notes.map((n, i) => (
                <li key={`n${i}`}>
                  <span className="tw-badge">{n.code}</span> {n.message}
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="tw-section" aria-labelledby="imp-cols">
          <h3 id="imp-cols" className="tw-section-title">
            {t('Columns ({count})', { count: preview.columns.length })}
          </h3>
          <datalist id="tw-unit-list">
            {units.map((u) => (
              <option key={u.code} value={u.code}>
                {u.label}
              </option>
            ))}
          </datalist>
          <div className="tw-table-scroll">
            <table className="tw-table tw-columns-table">
              <thead>
                <tr>
                  <th scope="col">{t('Source header')}</th>
                  <th scope="col">{t('Name')}</th>
                  <th scope="col">{t('Type')}</th>
                  <th scope="col">{t('Unit')}</th>
                  <th scope="col">{t('Role')}</th>
                  <th scope="col">{t('Null markers')}</th>
                </tr>
              </thead>
              <tbody>
                {preview.columns.map((c) => (
                  <tr key={c.id}>
                    <td className="tw-muted" title={c.sourceHeader.join(' / ')}>
                      {c.sourceHeader.join(' / ') || t('(column {n})', { n: c.sourceIndex + 1 })}
                    </td>
                    <td>
                      <input
                        aria-label={t('Name of {column}', { column: c.name })}
                        data-testid={TID.importColumn(c.id, 'name')}
                        value={String(columnValue(c, 'name') ?? '')}
                        onChange={(e) => setColumn(c, 'name', e.target.value)}
                      />
                    </td>
                    <td>
                      <select
                        aria-label={t('Type of {column}', { column: c.name })}
                        data-testid={TID.importColumn(c.id, 'type')}
                        value={String(columnValue(c, 'type'))}
                        onChange={(e) => setColumn(c, 'type', e.target.value)}
                      >
                        {TYPES.map((type) => (
                          <option key={type} value={type}>
                            {t(TYPE_TEXT[type])}
                          </option>
                        ))}
                      </select>
                      <Flags d={c.type} edited={edits[c.id]?.type !== undefined} />
                    </td>
                    <td>
                      <input
                        aria-label={t('Unit of {column}', { column: c.name })}
                        data-testid={TID.importColumn(c.id, 'unit')}
                        list="tw-unit-list"
                        placeholder={t('none')}
                        value={String(columnValue(c, 'unit') ?? '')}
                        onChange={(e) =>
                          setColumn(c, 'unit', e.target.value.trim() === '' ? null : e.target.value.trim())
                        }
                      />
                      <Flags d={c.unit} edited={edits[c.id]?.unit !== undefined} />
                    </td>
                    <td>
                      <select
                        aria-label={t('Role of {column}', { column: c.name })}
                        data-testid={TID.importColumn(c.id, 'role')}
                        value={String(columnValue(c, 'role'))}
                        onChange={(e) => setColumn(c, 'role', e.target.value)}
                      >
                        {ROLES.map((r) => (
                          <option key={r} value={r}>
                            {t(COLUMN_ROLE_TEXT[r])}
                          </option>
                        ))}
                      </select>
                      <Flags d={c.role} edited={edits[c.id]?.role !== undefined} />
                    </td>
                    <td>
                      <input
                        aria-label={t('Null markers of {column}', { column: c.name })}
                        data-testid={TID.importColumn(c.id, 'nullMarkers')}
                        value={(columnValue(c, 'nullMarkers') ?? []).join(', ')}
                        onChange={(e) =>
                          setColumn(
                            c,
                            'nullMarkers',
                            e.target.value
                              .split(',')
                              .map((s) => s.trim())
                              .filter((s) => s !== ''),
                          )
                        }
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="tw-section" aria-labelledby="imp-rows">
          <h3 id="imp-rows" className="tw-section-title">
            {t('First {count} rows, as they will be read', { count: preview.rows.length })}
          </h3>
          <div
            className="tw-table-scroll tw-preview-scroll"
            role="region"
            aria-label={t('The first rows as they will be imported')}
            tabIndex={0}
          >
            <table className="tw-table tw-preview-table" data-testid={TID.previewGrid}>
              <thead>
                <tr>
                  {preview.columns.map((c) => (
                    <th key={c.id} scope="col">
                      {c.name}
                      {c.unit.value === null ? '' : ` [${c.unit.value}]`}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((r, i) => (
                  <tr key={i}>
                    {preview.columns.map((c, j) => (
                      <td
                        key={c.id}
                        className={c.type.value === 'number' || c.type.value === 'integer' ? 'tw-num' : ''}
                      >
                        {formatCell(r[j] ?? null, c.type.value)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
      {reason.element}
    </div>
  );
}

function Flags(p: {
  d: { assumed: boolean; confidence: Confidence; evidence: string; method?: string };
  edited: boolean;
}): React.JSX.Element | null {
  const t = useT();
  if (p.edited) return <span className="tw-badge tw-badge-user">{t('changed')}</span>;
  if (p.d.method === 'mapping-template') {
    return (
      <span className="tw-badge tw-badge-template" title={p.d.evidence}>
        {t('template')}
      </span>
    );
  }
  if (!p.d.assumed) return null;
  return (
    <AssumedBadge
      title={t('{confidence} confidence: {evidence}', {
        confidence: t(CONFIDENCE_TEXT[p.d.confidence]),
        evidence: p.d.evidence,
      })}
    />
  );
}

function SettingsEditor(p: {
  options: FormatOptions;
  sniff: ImportPreview['sniff'];
  disabled: boolean;
  onChange(o: FormatOptions): void;
}): React.JSX.Element | null {
  const t = useT();
  const o = p.options;
  if (o.format === 'csv' || o.format === 'tsv') {
    const set = (patch: Partial<CsvOptions>) => p.onChange({ ...o, csv: { ...o.csv, ...patch } });
    const count = (v: string) => Math.max(0, Math.min(50, Math.trunc(Number(v) || 0)));
    return (
      <div className="tw-settings" role="group" aria-label={t('Reading settings')}>
        <label className="tw-field">
          <span>{t('Encoding')}</span>
          <select
            data-testid={TID.importOption('encoding')}
            disabled={p.disabled}
            value={o.csv.encoding}
            onChange={(e) => set({ encoding: e.target.value as CsvOptions['encoding'], bomLength: 0 })}
          >
            {ENCODINGS.map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </label>
        <label className="tw-field">
          <span>{t('Delimiter')}</span>
          <select
            data-testid={TID.importOption('delimiter')}
            disabled={p.disabled}
            value={o.csv.delimiter}
            onChange={(e) => set({ delimiter: e.target.value as CsvOptions['delimiter'] })}
          >
            {DELIMITERS.map((x) => (
              <option key={x.label} value={x.value}>
                {t(x.label)}
              </option>
            ))}
          </select>
        </label>
        <label className="tw-field">
          <span>{t('Decimal separator')}</span>
          <select
            data-testid={TID.importOption('decimalSeparator')}
            disabled={p.disabled}
            value={o.csv.decimalSeparator}
            onChange={(e) => set({ decimalSeparator: e.target.value as CsvOptions['decimalSeparator'] })}
          >
            <option value=".">{t('Point .')}</option>
            <option value=",">{t('Comma ,')}</option>
          </select>
        </label>
        <label className="tw-field">
          <span>{t('Header rows')}</span>
          <input
            type="number"
            min={0}
            max={10}
            data-testid={TID.importOption('headerRows')}
            disabled={p.disabled}
            value={o.csv.headerRows}
            onChange={(e) => set({ headerRows: count(e.target.value) })}
          />
        </label>
        <label className="tw-field">
          <span>{t('Lines to skip')}</span>
          <input
            type="number"
            min={0}
            max={50}
            data-testid={TID.importOption('skipLines')}
            disabled={p.disabled}
            value={o.csv.skipLines}
            onChange={(e) => set({ skipLines: count(e.target.value) })}
          />
        </label>
      </div>
    );
  }
  if (o.format === 'xlsx') {
    const sheets = p.sniff.sheets ?? [];
    const sheet = sheets.find((s) => s.name === o.xlsx.sheet);
    const set = (x: XlsxOptions) => p.onChange({ ...o, xlsx: x });
    // A data start row of 0 asks for the chosen table as layout detection finds it. Sheets read as
    // one stay so: the engine finds the sheets with the new table's columns again (D-48).
    const chooseSheet = (name: string) => {
      const { sheets: stack, ...rest } = o.xlsx;
      const tableIndex = sheets.find((s) => s.name === name)?.defaultTable ?? 0;
      set({
        ...rest,
        sheet: name,
        tableIndex,
        dataStartRow: 0,
        ...(stack === undefined ? {} : { sheets: [name, ...stack.filter((s) => s !== name)] }),
      });
    };
    const alike = p.sniff.alikeSheets ?? [];
    const totals = p.sniff.detections['totals'];
    const without = (key: 'sheets' | 'totals'): XlsxOptions => {
      const rest = { ...o.xlsx };
      delete rest[key];
      return rest;
    };
    return (
      <div className="tw-settings" role="group" aria-label={t('Reading settings')}>
        <label className="tw-field">
          <span>{t('Sheet')}</span>
          <select
            data-testid={TID.importOption('sheet')}
            disabled={p.disabled}
            value={o.xlsx.sheet}
            onChange={(e) => chooseSheet(e.target.value)}
          >
            {sheets.map((s) => (
              <option key={s.name} value={s.name}>
                {s.name}
                {s.state === 'visible' ? '' : ` (${s.state})`} — {s.dimension}
              </option>
            ))}
          </select>
        </label>
        {sheet !== undefined && sheet.tables.length > 1 && (
          <label className="tw-field">
            <span>{t('Table on the sheet')}</span>
            <select
              data-testid={TID.importOption('tableIndex')}
              disabled={p.disabled}
              value={o.xlsx.tableIndex}
              onChange={(e) => set({ ...o.xlsx, tableIndex: Number(e.target.value), dataStartRow: 0 })}
            >
              {sheet.tables.map((t, i) => (
                <option key={t.range} value={i}>
                  {t.range}
                </option>
              ))}
            </select>
          </label>
        )}
        {alike.length >= 2 && (
          <label className="tw-check-field tw-settings-check" title={alike.join(', ')}>
            <input
              type="checkbox"
              data-testid={TID.importOption('sheets')}
              disabled={p.disabled}
              checked={o.xlsx.sheets !== undefined}
              onChange={(e) => set(e.target.checked ? { ...o.xlsx, sheets: [...alike] } : without('sheets'))}
            />
            {t('Read the {count} sheets with this table as one dataset', { count: alike.length })}
          </label>
        )}
        {totals !== undefined && (
          <label className="tw-check-field tw-settings-check" title={totals.evidence}>
            <input
              type="checkbox"
              data-testid={TID.importOption('totals')}
              disabled={p.disabled}
              checked={o.xlsx.totals === 'leave-out'}
              onChange={(e) => set(e.target.checked ? { ...o.xlsx, totals: 'leave-out' } : without('totals'))}
            />
            {t('Leave out totals rows')}
          </label>
        )}
      </div>
    );
  }
  if (o.format === 'geotiff') {
    const images = p.sniff.detections['images']?.value;
    const sizes = Array.isArray(images) ? images.map(String) : [];
    if (sizes.length < 2) return null;
    return (
      <div className="tw-settings" role="group" aria-label={t('Reading settings')}>
        <label className="tw-field">
          <span>{t('Image')}</span>
          <select
            data-testid={TID.importOption('image')}
            disabled={p.disabled}
            value={o.geotiff.image}
            onChange={(e) => p.onChange({ ...o, geotiff: { image: Number(e.target.value) } })}
          >
            {sizes.map((size, i) => (
              <option key={size + String(i)} value={i}>
                {i === 0
                  ? t('Full resolution, {size} cells', { size })
                  : t('Overview {n}, {size} cells', { n: String(i), size })}
              </option>
            ))}
          </select>
        </label>
      </div>
    );
  }
  return null;
}

const LABELS: Record<string, string> = {
  encoding: msg('Text encoding'),
  delimiter: msg('Delimiter'),
  decimalSeparator: msg('Decimal separator'),
  thousandsSeparator: msg('Thousands separator'),
  headerRows: msg('Header rows'),
  skipLines: msg('Lines skipped before the header'),
  quote: msg('Quote character'),
  sheet: msg('Sheet'),
  tableIndex: msg('Table'),
  tableRange: msg('Table range'),
  date1904: msg('1904 date system'),
  sheets: msg('Sheets read as one'),
  reportDate: msg('Report date'),
  totals: msg('Totals rows'),
  crs: msg('Coordinate reference system'),
  columns: msg('Columns'),
  geometryTypes: msg('Geometry types'),
  rowCount: msg('Rows'),
  layer: msg('Layer'),
  images: msg('Images'),
  image: msg('Image read'),
  bands: msg('Bands'),
  nodata: msg('No-data value'),
  coordinates: msg('Coordinates'),
  columnTypes: msg('Column types'),
  columnRoles: msg('Column roles'),
  type: msg('type'),
  unit: msg('unit'),
  role: msg('role'),
  timezone: msg('time zone'),
  dateFormat: msg('date format'),
  nullMarkers: msg('null markers'),
};

/** Detected values shown in words rather than as the engine writes them. */
const VALUE_TEXT: Record<string, (v: unknown) => string> = {
  totals: (v) => (v === 'leave-out' ? t('left out') : t('kept')),
};

function label(property: string): string {
  const english = LABELS[property];
  return english === undefined ? property : t(english);
}

function columnName(preview: ImportPreview, columnId: string): string {
  return preview.columns.find((c) => c.id === columnId)?.name ?? columnId;
}
