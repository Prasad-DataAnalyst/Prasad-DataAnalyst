/**
 * The map view (FR-MAP-01 to FR-MAP-04): a stage's rows where they are, in WGS 84 longitude and
 * latitude, as the engine places them (getPlaces). A stage with more rows than the map draws is
 * shown as density cells (getDensity), and a view holding few enough of them shows their places;
 * clicking a cell zooms to it. Clicking a place selects its row,
 * which the grid and the properties panel follow, and a row selected elsewhere is marked on the
 * map. A basemap is read from a local PMTiles file; without one a graticule shows where the map is.
 * A box drawn on the map becomes a filter step, with a preview and a reason, for data in WGS 84.
 * MapLibre loads only when a map tab opens.
 */
import { useEffect, useRef, useState } from 'react';
import type { EngineClient } from '@tw/engine-api';
import type { DatasetId, DensityGrid, PlacesWindow, RowId, StepInput, StepPreview } from '@tw/model';
import { engineText, toErrorData, useT, useWorkbench, type CentreViewProps } from '@tw/ui-shell';
import { ErrorNote, useReasonPrompt } from './common';
import { applyStep } from './dialogs';
import { datasetFor, useEngineQuery, useProject } from './hooks';
import type { BasemapInfo, MapController } from './map-lib';
import { DETAIL_LIMIT, areaPredicate, densityLevel, themeColours, viewBox, type LonLatBox } from './map-style';
import { gotoRow } from './store';
import { TID } from './testids';

type MapLib = typeof import('./map-lib');

export function MapView(p: CentreViewProps): React.JSX.Element {
  const t = useT();
  const project = useProject();
  const datasetId = datasetFor(p.tab, project);
  if (datasetId === null)
    return <div className="tw-empty">{t('Import a file with coordinates to see it on the map.')}</div>;
  return <PlacesMap engine={p.engine} datasetId={datasetId} />;
}

type AreaState = { box: LonLatBox; reason: string } | { box: LonLatBox; step: StepInput; preview: StepPreview | null };

function sourceColumn(p: PlacesWindow | null | undefined): string | undefined {
  if (p?.source == null) return undefined;
  return 'geometry' in p.source ? p.source.geometry : p.source.x;
}

function PlacesMap(p: { engine: EngineClient; datasetId: DatasetId }): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const summary = useProject()?.datasets.find((d) => d.id === datasetId);
  const readOnly = useWorkbench((s) => s.project?.readOnly === true);
  const selection = useWorkbench((s) => s.selection);
  const select = useWorkbench((s) => s.select);
  const [stage, setStage] = useState<'working' | 'output'>('working');
  const places = useEngineQuery(
    engine,
    `places:${datasetId}:${stage}`,
    () => engine.getPlaces({ datasetId, stage, limit: DETAIL_LIMIT }),
    ['schema', 'steps', 'datasets', 'audit'],
  );
  // More rows than the map draws: the view decides between density cells and places.
  const large = places.data?.truncated === true;
  const [view, setView] = useState<{ box: LonLatBox; zoom: number } | null>(null);
  const [detail, setDetail] = useState<
    { mode: 'points'; places: PlacesWindow; density: DensityGrid } | { mode: 'density'; density: DensityGrid } | null
  >(null);
  const container = useRef<HTMLDivElement>(null);
  const controller = useRef<MapController | null>(null);
  const lib = useRef<MapLib | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [rendered, setRendered] = useState<number | null>(null);
  const [basemap, setBasemap] = useState<BasemapInfo | null>(null);
  const [basemapLoaded, setBasemapLoaded] = useState(false);
  const [drawing, setDrawing] = useState(false);
  const [area, setArea] = useState<AreaState | null>(null);
  const reason = useReasonPrompt();

  // The handlers the map calls read the latest state through this ref.
  const latest = useRef({ places: places.data, datasetId });
  useEffect(() => {
    latest.current = { places: places.data, datasetId };
  }, [places.data, datasetId]);

  useEffect(() => {
    let live = true;
    let made: MapController | null = null;
    import('./map-lib').then(
      (m) => {
        if (!live || container.current === null) return;
        lib.current = m;
        // The theme's tokens are set on the workbench, not the document, so they are read where the map is.
        const style = getComputedStyle(container.current);
        made = m.createMap(
          container.current,
          themeColours((n) => style.getPropertyValue(n)),
          {
            select: (rowId: RowId) => {
              const { datasetId: id, places: current } = latest.current;
              const columnId = sourceColumn(current);
              if (columnId === undefined) return;
              select({ kind: 'cell', datasetId: id, rowId, columnId });
              gotoRow(id, rowId, columnId);
            },
            area: (box: LonLatBox) => {
              setDrawing(false);
              const current = latest.current.places;
              if (current == null) return;
              const made = areaPredicate(current, box);
              if ('reason' in made) {
                setArea({ box, reason: made.reason });
                return;
              }
              const step: StepInput = { kind: 'filter', predicate: made.predicate };
              setArea({ box, step, preview: null });
              engine.previewStep(latest.current.datasetId, step).then(
                (preview) => setArea((a) => (a !== null && 'step' in a && a.step === step ? { ...a, preview } : a)),
                (e: unknown) =>
                  setArea((a) =>
                    a !== null && 'step' in a && a.step === step
                      ? { ...a, preview: { ok: false, error: toErrorData(e), description: '', sample: [] } }
                      : a,
                  ),
              );
            },
            rendered: (count: number) => setRendered(count),
            basemapLoaded: () => setBasemapLoaded(true),
            view: (bounds: LonLatBox, zoom: number) => setView({ box: viewBox(...bounds), zoom }),
          },
        );
        controller.current = made;
        setBasemap(m.currentBasemap());
        setReady(true);
      },
      (e: unknown) => live && setFailed(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
      made?.destroy();
      controller.current = null;
    };
  }, [engine, select]);

  // New places: fitted to the view the first time each stage is shown, kept in view after edits.
  // A large stage is fitted to the points of all its rows, which its density over the world gives.
  const fitted = useRef<string | null>(null);
  useEffect(() => {
    if (!ready || places.data == null) return;
    const key = `${datasetId}|${stage}`;
    const first = fitted.current !== key;
    fitted.current = key;
    if (!places.data.truncated) {
      controller.current?.setDensity(null);
      controller.current?.setPlaces(places.data, first);
      return;
    }
    controller.current?.setPlaces(null, false);
    if (!first) return;
    let live = true;
    engine.getDensity({ datasetId, stage, level: 0 }).then(
      (d) => {
        if (live && d.bounds !== null) controller.current?.fitBox(d.bounds);
      },
      (e: unknown) => live && setFailed(toErrorData(e).message),
    );
    return () => {
      live = false;
    };
  }, [ready, places.data, datasetId, stage, engine]);

  // A large stage: once the view settles, its density, and its places when it holds few enough.
  const asked = useRef(0);
  useEffect(() => {
    // Every change answers only the newest request, so an answer for an earlier view is dropped.
    const token = ++asked.current;
    if (!ready || !large || view === null) return;
    const timer = setTimeout(() => {
      const current = () => token === asked.current;
      const box = view.box;
      void (async () => {
        try {
          const density = await engine.getDensity({ datasetId, stage, level: densityLevel(view.zoom), bbox: box });
          if (!current()) return;
          if (density.counted <= DETAIL_LIMIT) {
            const inView = await engine.getPlaces({ datasetId, stage, bbox: box, limit: DETAIL_LIMIT });
            if (!current()) return;
            if (!inView.truncated) {
              controller.current?.setDensity(null);
              controller.current?.setPlaces(inView, false);
              setDetail({ mode: 'points', places: inView, density });
              return;
            }
          }
          controller.current?.setPlaces(null, false);
          controller.current?.setDensity(density);
          setDetail({ mode: 'density', density });
        } catch (e) {
          if (current()) setFailed(toErrorData(e).message);
        }
      })();
    }, 150);
    return () => clearTimeout(timer);
  }, [ready, large, view, places.data, engine, datasetId, stage]);

  const selectedRow = selection.kind === 'cell' && selection.datasetId === datasetId ? selection.rowId : null;
  useEffect(() => {
    if (ready) controller.current?.setSelected(selectedRow);
  }, [ready, selectedRow]);

  useEffect(() => {
    if (ready) controller.current?.setDrawing(drawing);
  }, [ready, drawing]);

  const chooseBasemap = async (file: File | null) => {
    if (file === null || lib.current === null) return;
    try {
      setFailed(null);
      setBasemapLoaded(false);
      setBasemap(await lib.current.openBasemap(file));
      controller.current?.refreshBasemap();
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    }
  };

  const clearArea = () => {
    setArea(null);
    controller.current?.clearArea();
  };

  const applyArea = async () => {
    if (area === null || !('step' in area) || area.preview?.ok !== true) return;
    const label = t('Keep rows within [{box}]', { box: area.box.join(', ') });
    const why = await reason.ask(label, t('Rows inside the drawn area'));
    if (why === null) return;
    if (await applyStep(engine, datasetId, area.step, why, label)) clearArea();
  };

  const data = places.data ?? undefined;
  const shown = !large
    ? null
    : detail === null
      ? t('reading the view…')
      : detail.mode === 'points'
        ? t('the {count} in view drawn', { count: detail.places.matched })
        : t('density of the {count} in view; zoom in or click a cell to see them', { count: detail.density.counted });
  const status =
    data === undefined
      ? t('Placing rows…')
      : data.unplaced !== null
        ? null
        : [
            t('{placed} of {rows} rows placed', { placed: data.placed, rows: data.rows }),
            data.transformed ? t('shown in WGS 84, transformed from {crs}', { crs: data.crs ?? '' }) : (data.crs ?? ''),
            shown,
          ]
            .filter((x) => x !== null && x !== '')
            .join(' · ');

  return (
    <div
      className="tw-view tw-map-view"
      data-testid={TID.mapView}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && drawing) setDrawing(false);
      }}
    >
      <div className="tw-view-toolbar" role="toolbar" aria-label={t('Map')}>
        <div className="tw-segmented" role="radiogroup" aria-label={t('Stage')} data-testid={TID.mapStage}>
          {(['working', 'output'] as const).map((s) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={stage === s}
              className={stage === s ? 'tw-seg-on' : ''}
              onClick={() => setStage(s)}
            >
              {s === 'working' ? t('Working data') : t('Output')}
            </button>
          ))}
        </div>
        <span className="tw-view-meta" data-testid={TID.mapStatus} aria-live="polite">
          {summary?.name ?? datasetId}
          {status === null ? '' : ` · ${status}`}
        </span>
        <span className="tw-toolbar-spacer" />
        <button
          type="button"
          aria-pressed={drawing}
          data-testid={TID.mapDraw}
          disabled={!ready || readOnly || data?.source == null}
          onClick={() => setDrawing((d) => !d)}
          title={t(
            'Drag a box on the map, or click two opposite corners, to keep the rows inside it; Escape stops drawing',
          )}
        >
          {drawing ? t('Drawing… (Esc to stop)') : t('Draw area')}
        </button>
        <label className="tw-inline-field">
          {t('Basemap')}
          <input
            type="file"
            accept=".pmtiles"
            data-testid={TID.mapBasemap}
            disabled={!ready}
            onChange={(e) => void chooseBasemap(e.currentTarget.files?.[0] ?? null)}
          />
        </label>
        <span className="tw-view-meta" data-testid={TID.mapBasemapStatus}>
          {basemap === null
            ? t('No basemap: a graticule every 10°')
            : t('{name} ({kind}, zoom {min} to {max})', {
                name: basemap.name,
                kind: basemap.kind === 'raster' ? t('raster') : t('vector'),
                min: basemap.minZoom,
                max: basemap.maxZoom,
              })}
        </span>
      </div>
      {data?.unplaced != null && (
        <ErrorNote
          error={{
            code: 'INVALID_INPUT',
            message: data.unplaced.reason,
            fix: data.unplaced.fix,
            ...(data.unplaced.reasonText === undefined ? {} : { messageText: data.unplaced.reasonText }),
            ...(data.unplaced.fixText === undefined ? {} : { fixText: data.unplaced.fixText }),
          }}
        />
      )}
      {failed !== null && (
        <div className="tw-error-note" role="alert">
          <strong>{failed}</strong>
        </div>
      )}
      {area !== null && (
        <div className="tw-map-area" data-testid={TID.mapArea} aria-live="polite">
          <span className="tw-mono">[{area.box.join(', ')}]</span>
          {'reason' in area ? (
            <span>{area.reason}</span>
          ) : area.preview === null ? (
            <span>{t('Previewing…')}</span>
          ) : area.preview.ok ? (
            <span>
              {t('{step}: {kept} of {rows} rows kept', {
                step: engineText(area.preview.description, area.preview.descriptionText, t),
                kept: area.preview.resultingRows ?? 0,
                rows: data?.rows ?? 0,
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
              data-testid={TID.mapAreaApply}
              disabled={area.preview?.ok !== true || readOnly}
              onClick={() => void applyArea()}
            >
              {t('Filter…')}
            </button>
          )}
          <button type="button" onClick={clearArea}>
            {t('Clear')}
          </button>
        </div>
      )}
      {/* A map is not mirrored in a right-to-left language: east stays on the right (UI-09). */}
      <div
        ref={container}
        dir="ltr"
        className="tw-map-canvas"
        data-testid={TID.mapCanvas}
        data-ready={ready && rendered !== null ? 'true' : 'false'}
        data-rendered={rendered ?? ''}
        data-mode={!large ? 'points' : (detail?.mode ?? 'loading')}
        data-cells={detail?.mode === 'density' ? detail.density.cells.length : ''}
        data-selected={selectedRow ?? ''}
        data-basemap={basemap === null ? 'none' : basemapLoaded ? 'loaded' : 'loading'}
        role="region"
        aria-label={t('Map of {dataset}', { dataset: summary?.name ?? datasetId })}
      />
      {reason.element}
    </div>
  );
}
