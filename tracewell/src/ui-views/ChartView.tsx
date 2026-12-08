/**
 * The chart view (FR-MAP-01, UI-05, SAD decision D-31): number columns of a stage against a date,
 * date-time or number column, each in a panel of its own on one shared x axis, drawn from the
 * points the engine keeps (getSeries), at most four per pixel column. Every line is drawn in the
 * accent colour, since a panel holds one column and its title names it; red, amber and green mean
 * status. A line breaks where a row has no number, and rows that share an x are drawn as points.
 *
 * Clicking a point selects that row's cell, which the grid, the map and the properties panel
 * follow; a row selected elsewhere is marked on every panel. The keyboard moves a cursor from
 * point to point and reads each value out. A drag, the zoom buttons or the From and To fields
 * narrow the range, and Filter to range… makes it a filter step, previewed and with a reason.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { EngineClient } from '@tw/engine-api';
import {
  SERIES_BUCKETS_MAX,
  SERIES_MAX,
  type CellValue,
  type ColumnId,
  type ColumnSchema,
  type DatasetId,
  type RowId,
  type SeriesLine,
  type SeriesWindow,
  type StepInput,
  type StepPreview,
} from '@tw/model';
import {
  engineText,
  formatCount,
  localeInfo,
  toErrorData,
  useT,
  useWorkbench,
  type CentreViewProps,
} from '@tw/ui-shell';
import {
  DAY_MS,
  boundText,
  canBeX,
  canBeY,
  defaultAxes,
  isTime,
  linesOf,
  nearest,
  numberTickText,
  numberTicks,
  parseBound,
  rangePredicate,
  snapRange,
  timeTickText,
  timeTicks,
  xText,
  zoomed,
  type Range,
} from './chart-scale';
import { ErrorNote, useReasonPrompt } from './common';
import { applyStep } from './dialogs';
import { datasetFor, useEngineQuery, useProject } from './hooks';
import { gotoRow } from './store';
import { TID } from './testids';

const PLOT_HEIGHT = 120;
const TOP = 8;
const AXIS_HEIGHT = 36;
const LEFT = 68;
const RIGHT = 16;
/** Points are kept this far inside the plot, so one at an end is not cut in half. */
const INSET = 6;
const DRAG_MIN = 4;
/** About this many value labels on a panel's axis: three to six, at least 20 pixels apart. */
const Y_TICKS = 3;
/** About one span per this many pixels: four points each is more than a line needs. */
const PIXELS_PER_SPAN = 1;
const SPAN_STEP = 64;

type Stage = 'working' | 'output';

export function ChartView(p: CentreViewProps): React.JSX.Element {
  const t = useT();
  const project = useProject();
  const datasetId = datasetFor(p.tab, project);
  if (datasetId === null)
    return <div className="tw-empty">{t('Import a file with dates or numbers to chart it.')}</div>;
  return <Chart key={datasetId} engine={p.engine} datasetId={datasetId} />;
}

/** The axes in use: the ones chosen while they still fit the stage, else the defaults. */
function axesFor(columns: readonly ColumnSchema[], chosen: { x: ColumnId | null; y: ColumnId[] } | null) {
  const fallback = defaultAxes(columns);
  if (chosen === null) return fallback;
  const x = columns.find((c) => c.id === chosen.x && canBeX(c))?.id ?? fallback.x;
  const y = chosen.y.filter((id) => columns.some((c) => c.id === id && canBeY(c)));
  return { x, y: y.length > 0 ? y : fallback.y.filter((id) => id !== x) };
}

/** A cell's x: the number, or milliseconds since 1970 for a date or a date-time. */
function cellX(v: CellValue | undefined): number | null {
  if (typeof v === 'number') return v;
  if (v === null || v === undefined || typeof v !== 'object') return null;
  if ('date' in v) return Date.parse(`${v.date}T00:00:00.000Z`);
  if ('datetime' in v) return Date.parse(v.datetime);
  return null;
}

/** A row's cells at a stage, found by its ID: rows are in ascending row-ID order. */
async function rowCells(
  engine: EngineClient,
  datasetId: DatasetId,
  stage: Stage,
  rowId: RowId,
  columns: ColumnId[],
): Promise<CellValue[] | null> {
  const at = async (offset: number) =>
    (await engine.getRows({ datasetId, stage, offset, limit: 1, columns })).rows[0] ?? null;
  const first = await engine.getRows({ datasetId, stage, offset: 0, limit: 1, columns });
  let lo = 0;
  let hi = first.totalRows - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const row = await at(mid);
    if (row === null) return null;
    if (row.rowId === rowId) return row.cells;
    if (row.rowId < rowId) lo = mid + 1;
    else hi = mid - 1;
  }
  return null;
}

function useWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** The x shown: the range asked for or the rows' extent, widened when it is a single value. */
function shownDomain(w: SeriesWindow, range: Range | null): Range | null {
  const d = range ?? w.extent;
  if (d === null) return null;
  if (d[0] < d[1]) return d;
  const pad = isTime(w.x.type) ? DAY_MS / 2 : Math.max(Math.abs(d[0]) * 0.05, 0.5);
  return [d[0] - pad, d[1] + pad];
}

function scaleOf(domain: Range, from: number, to: number): (v: number) => number {
  const k = (to - from) / (domain[1] - domain[0]);
  return (v) => from + (v - domain[0]) * k;
}

interface Mark {
  rowId: RowId;
  x: number | null;
  y: (number | null)[];
}

type AreaState =
  { range: Range; reason: string } | { range: Range; step: StepInput; preview: StepPreview | null; label: string };

function Chart(p: { engine: EngineClient; datasetId: DatasetId }): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const summary = useProject()?.datasets.find((d) => d.id === datasetId);
  const readOnly = useWorkbench((s) => s.project?.readOnly === true);
  const locale = useWorkbench((s) => localeInfo(s.locale).formats);
  const selection = useWorkbench((s) => s.selection);
  const select = useWorkbench((s) => s.select);
  const [stage, setStage] = useState<Stage>('working');
  const schema = useEngineQuery(
    engine,
    `chart-schema:${datasetId}:${stage}`,
    () => engine.getSchema(datasetId, stage),
    ['schema', 'steps', 'datasets'],
  );
  const columns = useMemo(() => schema.data?.columns ?? [], [schema.data]);
  const [chosen, setChosen] = useState<{ x: ColumnId | null; y: ColumnId[] } | null>(null);
  const axes = useMemo(() => axesFor(columns, chosen), [columns, chosen]);
  const [range, setRange] = useState<Range | null>(null);
  const plotRef = useRef<HTMLDivElement>(null);
  const width = useWidth(plotRef);
  const plotWidth = Math.max(0, width - LEFT - RIGHT);
  const buckets = Math.min(
    SERIES_BUCKETS_MAX,
    Math.max(SPAN_STEP, Math.ceil(plotWidth / PIXELS_PER_SPAN / SPAN_STEP) * SPAN_STEP),
  );
  const x = axes.x;
  const key =
    x === null || axes.y.length === 0 || width === 0
      ? null
      : `series:${datasetId}:${stage}:${x}:${axes.y.join(',')}:${buckets}:${range?.join(',') ?? ''}`;
  const series = useEngineQuery(
    engine,
    key,
    () =>
      engine.getSeries({
        datasetId,
        stage,
        x: x as ColumnId,
        y: axes.y,
        buckets,
        ...(range === null ? {} : { range }),
      }),
    ['schema', 'steps', 'datasets', 'audit'],
  );
  // While a new range or column loads, the last chart stays, faded, so nothing jumps.
  const [held, setHeld] = useState<SeriesWindow | null>(null);
  if (series.data !== null && series.data !== held) setHeld(series.data);
  const w = series.data ?? (key === null ? null : held);
  const loading = series.data === null && key !== null;

  // A resampled output's rows are periods, not rows of the file: they are not linked to the grid.
  const resampled = stage === 'output' && (summary?.steps ?? []).some((s) => s.kind === 'resample');
  const selectedRow =
    !resampled && selection.kind === 'cell' && selection.datasetId === datasetId ? selection.rowId : null;
  // The selected row's values, found by its ID, for the rule and rings that mark it on every panel.
  const markKey =
    selectedRow === null || w === null
      ? null
      : `${stage}:${selectedRow}:${[w.x.columnId, ...w.series.map((s) => s.columnId)].join(',')}`;
  const [found, setFound] = useState<{ key: string; mark: Mark | null } | null>(null);
  useEffect(() => {
    if (markKey === null || selectedRow === null || w === null) return;
    let live = true;
    const ids = [w.x.columnId, ...w.series.map((s) => s.columnId)];
    const timer = setTimeout(() => {
      rowCells(engine, datasetId, stage, selectedRow, ids).then(
        (cells) =>
          live &&
          setFound({
            key: markKey,
            mark:
              cells === null
                ? null
                : {
                    rowId: selectedRow,
                    x: cellX(cells[0]),
                    y: cells.slice(1).map((v) => (typeof v === 'number' ? v : null)),
                  },
          }),
        () => live && setFound({ key: markKey, mark: null }),
      );
    }, 120);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [engine, datasetId, stage, selectedRow, w, markKey]);
  const marked = found !== null && found.key === markKey ? found.mark : null;

  const reason = useReasonPrompt();
  const [area, setArea] = useState<AreaState | null>(null);
  const changeStage = (s: Stage) => {
    setStage(s);
    setRange(null);
    setArea(null);
  };

  const pick = useCallback(
    (rowId: RowId, columnId: ColumnId) => {
      if (resampled) return;
      select({ kind: 'cell', datasetId, rowId, columnId });
      gotoRow(datasetId, rowId, columnId);
    },
    [resampled, select, datasetId],
  );

  const filterToRange = () => {
    if (w === null || range === null) return;
    const made = rangePredicate(w.x, range);
    if ('reason' in made) {
      setArea({ range, reason: made.reason });
      return;
    }
    const step: StepInput = { kind: 'filter', predicate: made.predicate };
    const label = t('Keep rows with {column} from {from} to {to}', { column: w.x.name, from: made.from, to: made.to });
    setArea({ range, step, preview: null, label });
    engine.previewStep(datasetId, step).then(
      (preview) => setArea((a) => (a !== null && 'step' in a && a.step === step ? { ...a, preview } : a)),
      (e: unknown) =>
        setArea((a) =>
          a !== null && 'step' in a && a.step === step
            ? { ...a, preview: { ok: false, error: toErrorData(e), description: '', sample: [] } }
            : a,
        ),
    );
  };

  const applyArea = async () => {
    if (area === null || !('step' in area) || area.preview?.ok !== true) return;
    const why = await reason.ask(area.label, t('Rows in the range charted'));
    if (why === null) return;
    if (await applyStep(engine, datasetId, area.step, why, area.label)) {
      setArea(null);
      setRange(null);
      setStage('output');
    }
  };

  const extent = w?.extent ?? null;
  const shown = range ?? extent;
  const zoom = (factor: number, centre?: number) => {
    if (w === null || extent === null || shown === null) return;
    setRange(zoomed(range, extent, centre ?? (shown[0] + shown[1]) / 2, factor, w.x.type));
  };

  const xType = w?.x.type ?? 'number';
  const status =
    w === null
      ? schema.data !== null && x === null
        ? t('This stage has no date, date-time or number column to chart against.')
        : null
      : [
          t('{matched} of {rows} rows charted', { matched: formatCount(w.matched), rows: formatCount(w.rows) }),
          w.rows > w.placed
            ? t('{count} rows have no {column}', { count: formatCount(w.rows - w.placed), column: w.x.name })
            : '',
          w.decimated ? t("each pixel column shows its range's first, last, least and greatest values") : '',
          w.repeats ? t('rows share x values, so the points are not joined') : '',
          resampled ? t('periods of the resample, not linked to the grid') : '',
        ]
          .filter((s) => s !== '')
          .join(' · ');

  const yChoices = columns.filter((c) => canBeY(c) && c.id !== x);

  return (
    <div className="tw-view tw-chart-view" data-testid={TID.chartView}>
      <div className="tw-view-toolbar" role="toolbar" aria-label={t('Chart')}>
        <div className="tw-segmented" role="radiogroup" aria-label={t('Stage')} data-testid={TID.chartStage}>
          {(['working', 'output'] as const).map((s) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={stage === s}
              className={stage === s ? 'tw-seg-on' : ''}
              onClick={() => changeStage(s)}
            >
              {s === 'working' ? t('Working data') : t('Output')}
            </button>
          ))}
        </div>
        <label className="tw-inline-field">
          {t('X axis')}
          <select
            data-testid={TID.chartX}
            value={x ?? ''}
            onChange={(e) => {
              const next = e.currentTarget.value;
              setChosen({ x: next, y: axes.y.filter((id) => id !== next) });
              setRange(null);
              setArea(null);
            }}
          >
            {x === null && <option value="">{t('None')}</option>}
            {columns.filter(canBeX).map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <ColumnPicker choices={yChoices} plotted={axes.y} onChange={(y) => setChosen({ x, y })} />
        <span className="tw-toolbar-spacer" />
        <RangeFields
          key={`${datasetId}:${stage}:${x ?? ''}:${shown?.join(',') ?? ''}`}
          type={xType}
          shown={shown}
          disabled={w === null || extent === null}
          onRange={(r) => {
            setRange(r);
            setArea(null);
          }}
        />
        <button
          type="button"
          data-testid={TID.chartZoomIn}
          disabled={w === null || extent === null}
          onClick={() => zoom(0.5)}
          title={t('Zoom in on the middle of the range; + does the same at the cursor')}
        >
          {t('Zoom in')}
        </button>
        <button
          type="button"
          data-testid={TID.chartZoomOut}
          disabled={range === null}
          onClick={() => zoom(2)}
          title={t('Zoom out; − does the same at the cursor')}
        >
          {t('Zoom out')}
        </button>
        <button
          type="button"
          data-testid={TID.chartWhole}
          disabled={range === null}
          onClick={() => {
            setRange(null);
            setArea(null);
          }}
        >
          {t('Whole range')}
        </button>
        <button
          type="button"
          data-testid={TID.chartFilter}
          disabled={range === null || readOnly || w === null}
          onClick={filterToRange}
          title={t('Keep only the rows in the range shown, as a filter step with a reason')}
        >
          {t('Filter to range…')}
        </button>
      </div>
      <div className="tw-view-meta tw-chart-status" data-testid={TID.chartStatus} aria-live="polite">
        {summary?.name ?? datasetId}
        {status === null ? '' : ` · ${status}`}
      </div>
      {series.error !== null && <ErrorNote error={series.error} />}
      {schema.error !== null && <ErrorNote error={schema.error} />}
      {area !== null && (
        <div className="tw-map-area" data-testid={TID.chartArea} aria-live="polite">
          {'reason' in area ? (
            <span>{area.reason}</span>
          ) : area.preview === null ? (
            <span>{t('Previewing…')}</span>
          ) : area.preview.ok ? (
            <span>
              {t('{step}: {kept} of {rows} rows kept', {
                step: engineText(area.preview.description, area.preview.descriptionText, t),
                kept: area.preview.resultingRows ?? 0,
                rows: w?.rows ?? 0,
              })}
            </span>
          ) : (
            <ErrorNote error={area.preview.error} />
          )}
          <span className="tw-toolbar-spacer" />
          {'step' in area && (
            <button
              type="button"
              className="tw-primary"
              data-testid={TID.chartAreaApply}
              disabled={area.preview?.ok !== true || readOnly}
              onClick={() => void applyArea()}
            >
              {t('Filter…')}
            </button>
          )}
          <button type="button" onClick={() => setArea(null)}>
            {t('Clear')}
          </button>
        </div>
      )}
      {/* A chart is not mirrored in a right-to-left language: time runs left to right, as on the map east stays on the right (UI-09). */}
      <div ref={plotRef} dir="ltr" className="tw-chart-body" data-loading={loading ? 'true' : 'false'}>
        {w !== null && width > 0 && (
          <Panels
            w={w}
            range={range}
            width={width}
            locale={locale}
            marked={marked}
            loading={loading}
            onPick={pick}
            onRange={(r) => {
              setRange(r);
              setArea(null);
            }}
            onZoom={zoom}
          />
        )}
      </div>
      {w !== null && <Summary w={w} />}
      {reason.element}
    </div>
  );
}

/** The columns plotted: a list that opens under its button and closes on Escape or a click outside. */
function ColumnPicker(p: {
  choices: readonly ColumnSchema[];
  plotted: readonly ColumnId[];
  onChange: (y: ColumnId[]) => void;
}): React.JSX.Element {
  const t = useT();
  const ref = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const el = ref.current;
      if (el !== null && !el.contains(e.target as Node)) el.open = false;
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);
  return (
    <details
      ref={ref}
      className="tw-chart-columns"
      data-testid={TID.chartColumns}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      onKeyDown={(e) => {
        const el = ref.current;
        if (e.key !== 'Escape' || el === null || !el.open) return;
        e.stopPropagation();
        el.open = false;
        el.querySelector('summary')?.focus();
      }}
    >
      <summary>{t('Columns plotted ({count} of {max})', { count: p.plotted.length, max: SERIES_MAX })}</summary>
      <fieldset className="tw-chart-column-list">
        <legend className="tw-visually-hidden">{t('Columns plotted')}</legend>
        {p.choices.length === 0 && <span className="tw-muted">{t('No number columns at this stage.')}</span>}
        {p.choices.map((c) => {
          const on = p.plotted.includes(c.id);
          return (
            <label key={c.id}>
              <input
                type="checkbox"
                data-testid={TID.chartColumn(c.id)}
                checked={on}
                disabled={on ? p.plotted.length === 1 : p.plotted.length >= SERIES_MAX}
                onChange={() => p.onChange(on ? p.plotted.filter((id) => id !== c.id) : [...p.plotted, c.id])}
              />
              {c.name}
              {c.unit.value !== null && <span className="tw-muted"> ({c.unit.value})</span>}
            </label>
          );
        })}
      </fieldset>
    </details>
  );
}

/** The From and To fields: a range typed in the x column's values, the alternative to dragging. */
function RangeFields(p: {
  type: SeriesWindow['x']['type'];
  shown: Range | null;
  disabled: boolean;
  onRange: (r: Range | null) => void;
}): React.JSX.Element {
  const t = useT();
  const [from, setFrom] = useState(p.shown === null ? '' : boundText(p.shown[0], p.type));
  const [to, setTo] = useState(p.shown === null ? '' : boundText(p.shown[1], p.type));
  const [problem, setProblem] = useState<string | null>(null);
  const commit = () => {
    const lo = parseBound(from, p.type, false);
    const hi = parseBound(to, p.type, true);
    if (lo === null || hi === null) {
      setProblem(
        isTime(p.type)
          ? t('Write each end as YYYY-MM-DD, or YYYY-MM-DDTHH:MM in UTC.')
          : t('Write each end as a number, such as 1500 or -2.5.'),
      );
      return;
    }
    // Ends typed are kept as they are, in either order; only dates and whole numbers are rounded in.
    const ends: Range = lo <= hi ? [lo, hi] : [hi, lo];
    const r = p.type === 'date' || p.type === 'integer' ? snapRange(ends, p.type) : ends;
    if (r === null) {
      setProblem(t('No value of this column lies between these ends.'));
      return;
    }
    setProblem(null);
    p.onRange(r);
  };
  const field = (value: string, set: (v: string) => void, label: string, testid: string) => (
    <label className="tw-inline-field">
      {label}
      <input
        type="text"
        size={p.type === 'datetime' ? 21 : 11}
        data-testid={testid}
        value={value}
        disabled={p.disabled}
        aria-invalid={problem !== null}
        onChange={(e) => set(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
        }}
        onBlur={(e) => {
          if (!e.currentTarget.parentElement?.parentElement?.contains(e.relatedTarget as Node | null)) commit();
        }}
      />
    </label>
  );
  return (
    <span className="tw-chart-range" role="group" aria-label={t('Range')}>
      {field(from, setFrom, t('From'), TID.chartFrom)}
      {field(to, setTo, t('To'), TID.chartTo)}
      {problem !== null && (
        <span className="tw-fail" role="alert">
          {problem}
        </span>
      )}
    </span>
  );
}

interface PanelsProps {
  w: SeriesWindow;
  range: Range | null;
  width: number;
  locale: string;
  marked: Mark | null;
  loading: boolean;
  onPick: (rowId: RowId, columnId: ColumnId) => void;
  onRange: (r: Range | null) => void;
  onZoom: (factor: number, centre?: number) => void;
}

/** The panels, one per column, on one x axis, with the cursor, the marked row and a drag to zoom. */
function Panels(p: PanelsProps): React.JSX.Element {
  const t = useT();
  const { w, locale } = p;
  const domain = shownDomain(w, p.range);
  const plotRight = p.width - RIGHT;
  const sx = useMemo(
    () => (domain === null ? (v: number) => v : scaleOf(domain, LEFT + INSET, plotRight - INSET)),
    [domain, plotRight],
  );
  const invert = (px: number) =>
    domain === null
      ? 0
      : domain[0] + ((px - LEFT - INSET) / (plotRight - INSET - LEFT - INSET)) * (domain[1] - domain[0]);
  const [cursor, setCursor] = useState<{ panel: number; index: number; keyboard: boolean } | null>(null);
  const [drag, setDrag] = useState<{ panel: number; from: number; to: number } | null>(null);
  const [said, setSaid] = useState('');
  const readout = useId();
  // Each panel takes the focus in turn (a roving tab stop), so the one in use is scrolled into view.
  const sections = useRef<(HTMLElement | null)[]>([]);
  const focusPanel = Math.min(cursor?.panel ?? 0, w.series.length - 1);

  const xTicks = useMemo(() => {
    if (domain === null) return [];
    const count = Math.max(2, Math.floor((plotRight - LEFT) / 110));
    if (isTime(w.x.type)) {
      const tt = timeTicks(domain[0], domain[1], count);
      const years = new Date(domain[0]).getUTCFullYear() !== new Date(domain[1]).getUTCFullYear();
      return tt.ticks.map((v, i) => ({ v, ...timeTickText(v, tt.unit, locale, i === 0, years) }));
    }
    const nt = numberTicks(domain[0], domain[1], count);
    return nt.ticks
      .filter((v) => v >= domain[0] && v <= domain[1])
      .map((v) => ({ v, text: numberTickText(v, nt.step, locale), day: null }));
  }, [domain, plotRight, w.x.type, locale]);

  const describe = useCallback(
    (s: SeriesLine, i: number) => {
      const value = s.y[i];
      const at = s.x[i];
      if (value === undefined || at === undefined) return '';
      return t('{column}: {value} at {x}', {
        column: s.name,
        value: `${String(value)}${s.unit === null ? '' : ` ${s.unit}`}`,
        x: xText(at, w.x.type),
      });
    },
    [t, w.x.type],
  );

  const move = (panel: number, index: number) => {
    const s = w.series[panel];
    if (s === undefined) return;
    if (s.x.length === 0) {
      setCursor({ panel, index: -1, keyboard: true });
      setSaid(t('{column}: no numbers in this range', { column: s.name }));
      return;
    }
    const i = Math.max(0, Math.min(s.x.length - 1, index));
    setCursor({ panel, index: i, keyboard: true });
    setSaid(describe(s, i));
  };

  const onKey = (e: React.KeyboardEvent, panel: number) => {
    const s = w.series[panel];
    if (s === undefined) return;
    // The cursor's point on this panel, or else the point nearest the cursor's x on another.
    const cursorAt = cursor === null ? undefined : w.series[cursor.panel]?.x[cursor.index];
    const index = cursor?.panel === panel ? cursor.index : cursorAt === undefined ? -1 : nearest(s.x, cursorAt);
    const at = index >= 0 ? s.x[index] : undefined;
    switch (e.key) {
      case 'ArrowRight':
        move(panel, index < 0 ? 0 : index + 1);
        break;
      case 'ArrowLeft':
        move(panel, index < 0 ? s.x.length - 1 : index - 1);
        break;
      case 'Home':
        move(panel, 0);
        break;
      case 'End':
        move(panel, s.x.length - 1);
        break;
      case 'ArrowDown':
      case 'ArrowUp': {
        const next = panel + (e.key === 'ArrowDown' ? 1 : -1);
        const other = w.series[next];
        if (other === undefined) return;
        move(next, at === undefined ? 0 : nearest(other.x, at));
        sections.current[next]?.focus();
        break;
      }
      case 'Enter':
      case ' ': {
        const rowId = index >= 0 ? s.rowIds[index] : undefined;
        if (rowId === undefined) return;
        p.onPick(rowId, s.columnId);
        break;
      }
      case '+':
      case '=':
        p.onZoom(0.5, at);
        break;
      case '-':
      case '_':
        p.onZoom(2, at);
        break;
      case 'Escape':
        if (drag === null && cursor === null) return;
        setDrag(null);
        setCursor(null);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  const pointer = (panel: number, e: React.PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    return { panel, px: Math.min(plotRight, Math.max(LEFT, e.clientX - box.left)) };
  };

  const hover = (panel: number, px: number) => {
    const s = w.series[panel];
    if (s === undefined || s.x.length === 0) return;
    setCursor({ panel, index: nearest(s.x, invert(px)), keyboard: false });
  };

  const markedX = p.marked?.x ?? null;
  const markShown = markedX !== null && domain !== null && markedX >= domain[0] && markedX <= domain[1];

  return (
    <div
      className="tw-chart-panels"
      data-testid={TID.chartPlot}
      data-range={p.range?.join(',') ?? ''}
      data-decimated={w.decimated ? 'true' : 'false'}
      data-repeats={w.repeats ? 'true' : 'false'}
      data-marked={markShown ? String(p.marked?.rowId) : ''}
      data-cursor={cursor === null ? '' : `${cursor.panel}:${cursor.index}`}
      role="group"
      aria-roledescription={t('chart')}
      aria-label={t('{columns} by {x}', { columns: w.series.map((s) => s.name).join(', '), x: w.x.name })}
      style={{ opacity: p.loading ? 0.55 : 1 }}
    >
      {w.series.map((s, panel) => {
        const lastPanel = panel === w.series.length - 1;
        const height = TOP + PLOT_HEIGHT + (lastPanel ? AXIS_HEIGHT : 8);
        const bottom = TOP + PLOT_HEIGHT;
        let least = Infinity;
        let most = -Infinity;
        for (const v of s.y) {
          if (v < least) least = v;
          if (v > most) most = v;
        }
        const yTicks = s.y.length === 0 ? null : numberTicks(least, most, Y_TICKS);
        const sy = yTicks === null ? (v: number) => v : scaleOf(yTicks.domain, bottom - INSET, TOP + INSET);
        const { line, dots } =
          domain === null ? { line: '', dots: '' } : linesOf(s.x, s.y, s.breaks, sx, sy, w.repeats);
        const here = cursor?.panel === panel ? cursor.index : -1;
        const cursorX = cursor === null ? undefined : w.series[cursor.panel]?.x[cursor.index];
        const value = here >= 0 ? s.y[here] : undefined;
        const markedY = p.marked?.y[panel] ?? null;
        const title = s.unit === null ? s.name : `${s.name} (${s.unit})`;
        return (
          <section
            key={s.columnId}
            ref={(el) => {
              sections.current[panel] = el;
            }}
            className="tw-chart-panel"
            data-testid={TID.chartPanel(s.columnId)}
            data-points={s.x.length}
            tabIndex={panel === focusPanel ? 0 : -1}
            role="group"
            aria-label={t(
              '{column} by {x}. Arrow keys move from point to point, Up and Down change panel, Enter selects the row, + and − zoom.',
              { column: title, x: w.x.name },
            )}
            aria-describedby={readout}
            onKeyDown={(e) => onKey(e, panel)}
            onBlur={() => setCursor((c) => (c?.keyboard === true ? c : null))}
          >
            <h3 className="tw-chart-title">
              {title}
              {s.missing > 0 && (
                <span className="tw-muted"> · {t('{count} missing', { count: formatCount(s.missing) })}</span>
              )}
            </h3>
            <svg
              width={p.width}
              height={height}
              role="img"
              aria-label={
                s.x.length === 0
                  ? t('{column}: no numbers in this range', { column: title })
                  : t('{column} by {x}: {count} points from {least} to {most}', {
                      column: title,
                      x: w.x.name,
                      count: s.x.length,
                      least: String(least),
                      most: String(most),
                    })
              }
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                const at = pointer(panel, e);
                e.currentTarget.setPointerCapture(e.pointerId);
                setDrag({ panel, from: at.px, to: at.px });
              }}
              onPointerMove={(e) => {
                const at = pointer(panel, e);
                if (drag !== null) setDrag({ ...drag, to: at.px });
                hover(panel, at.px);
              }}
              onPointerUp={(e) => {
                const at = pointer(panel, e);
                const d = drag;
                setDrag(null);
                if (d === null) return;
                if (Math.abs(at.px - d.from) >= DRAG_MIN) {
                  const r = snapRange([invert(d.from), invert(at.px)], w.x.type);
                  if (r !== null) p.onRange(r);
                  return;
                }
                const i = nearest(s.x, invert(at.px));
                const rowId = s.rowIds[i];
                if (rowId !== undefined) {
                  setCursor({ panel, index: i, keyboard: false });
                  p.onPick(rowId, s.columnId);
                }
              }}
              onPointerLeave={() => setCursor((c) => (c?.keyboard === true ? c : null))}
            >
              <rect
                className="tw-chart-frame"
                x={LEFT}
                y={TOP}
                width={Math.max(0, plotRight - LEFT)}
                height={PLOT_HEIGHT}
              />
              {xTicks.map((tick) => (
                <line
                  key={`x${tick.v}`}
                  className="tw-chart-grid"
                  x1={sx(tick.v)}
                  x2={sx(tick.v)}
                  y1={TOP}
                  y2={bottom}
                />
              ))}
              {yTicks?.ticks.map((v) => (
                <g key={`y${v}`}>
                  <line className="tw-chart-grid" x1={LEFT} x2={plotRight} y1={sy(v)} y2={sy(v)} />
                  <text className="tw-chart-tick" x={LEFT - 6} y={sy(v)} dy="0.32em" textAnchor="end">
                    {numberTickText(v, yTicks.step, locale)}
                  </text>
                </g>
              ))}
              <path className="tw-chart-line" d={line} />
              <path className="tw-chart-dots" d={dots} />
              {markShown && (
                <g className="tw-chart-mark">
                  <line x1={sx(markedX)} x2={sx(markedX)} y1={TOP} y2={bottom} />
                  {markedY !== null && <circle cx={sx(markedX)} cy={sy(markedY)} r={5} />}
                </g>
              )}
              {cursorX !== undefined && (
                <line className="tw-chart-cursor" x1={sx(cursorX)} x2={sx(cursorX)} y1={TOP} y2={bottom} />
              )}
              {here >= 0 && value !== undefined && (
                <circle className="tw-chart-point" cx={sx(s.x[here] as number)} cy={sy(value)} r={4} />
              )}
              {drag !== null && drag.panel === panel && Math.abs(drag.to - drag.from) >= DRAG_MIN && (
                <rect
                  className="tw-chart-drag"
                  x={Math.min(drag.from, drag.to)}
                  y={TOP}
                  width={Math.abs(drag.to - drag.from)}
                  height={PLOT_HEIGHT}
                />
              )}
              {lastPanel &&
                xTicks.map((tick) => (
                  <text key={`l${tick.v}`} className="tw-chart-tick" x={sx(tick.v)} y={bottom + 14} textAnchor="middle">
                    {tick.text}
                    {tick.day !== null && (
                      <tspan x={sx(tick.v)} dy="1.2em">
                        {tick.day}
                      </tspan>
                    )}
                  </text>
                ))}
            </svg>
            {lastPanel && (
              <div className="tw-chart-x-title">
                {w.x.name}
                {w.x.type === 'datetime' ? ` (${t('UTC')})` : w.x.unit === null ? '' : ` (${w.x.unit})`}
              </div>
            )}
          </section>
        );
      })}
      <div id={readout} data-testid={TID.chartReadout} className="tw-chart-readout" aria-live="polite">
        {cursor === null
          ? ''
          : cursor.keyboard
            ? said
            : (() => {
                const s = w.series[cursor.panel];
                return s === undefined ? '' : describe(s, cursor.index);
              })()}
      </div>
    </div>
  );
}

/** The chart as a table: each column's points, missing numbers, least, greatest, first and last. */
function Summary(p: { w: SeriesWindow }): React.JSX.Element {
  const t = useT();
  const { w } = p;
  const at = (s: SeriesLine, i: number) => {
    const v = s.y[i];
    const x = s.x[i];
    return v === undefined || x === undefined ? '' : t('{value} at {x}', { value: String(v), x: xText(x, w.x.type) });
  };
  return (
    <details className="tw-chart-summary" data-testid={TID.chartSummary}>
      <summary>{t('Values charted, as a table')}</summary>
      <table className="tw-table">
        <thead>
          <tr>
            <th scope="col">{t('Column')}</th>
            <th scope="col">{t('Unit')}</th>
            <th scope="col">{t('Points drawn')}</th>
            <th scope="col">{t('Missing')}</th>
            <th scope="col">{t('Least')}</th>
            <th scope="col">{t('Greatest')}</th>
            <th scope="col">{t('First')}</th>
            <th scope="col">{t('Last')}</th>
          </tr>
        </thead>
        <tbody>
          {w.series.map((s) => {
            let least = -1;
            let most = -1;
            s.y.forEach((v, i) => {
              if (least < 0 || v < (s.y[least] as number)) least = i;
              if (most < 0 || v > (s.y[most] as number)) most = i;
            });
            return (
              <tr key={s.columnId}>
                <th scope="row">{s.name}</th>
                <td>{s.unit ?? ''}</td>
                <td className="tw-num">{formatCount(s.x.length)}</td>
                <td className="tw-num">{formatCount(s.missing)}</td>
                <td>{least < 0 ? '' : at(s, least)}</td>
                <td>{most < 0 ? '' : at(s, most)}</td>
                <td>{s.x.length === 0 ? '' : at(s, 0)}</td>
                <td>{s.x.length === 0 ? '' : at(s, s.x.length - 1)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </details>
  );
}
