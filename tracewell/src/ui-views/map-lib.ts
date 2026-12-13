/**
 * The maps themselves, with MapLibre GL JS, loaded only when a map opens: a stage's places drawn
 * over a basemap read from a local PMTiles file, or over a graticule when there is none, with the
 * selected row marked and a box drawn to filter by; and an attribution's measurements, equipment
 * and candidates over the same basemap. MapLibre's worker is a file of the application's own
 * origin, as the Content Security Policy requires, and basemap tiles are read from the chosen file
 * through the pmtiles protocol: nothing is fetched from a network (NFR-07).
 */
import {
  AttributionControl,
  Map as MapLibre,
  NavigationControl,
  ScaleControl,
  addProtocol,
  setWorkerUrl,
  type GeoJSONSource,
  type LayerSpecification,
  type MapMouseEvent,
  type SourceSpecification,
  type StyleSpecification,
} from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import { FileSource, PMTiles, Protocol } from 'pmtiles';
import type { DensityGrid, PlacesWindow, RowId } from '@tw/model';
import {
  squareIcon,
  type AttributionColours,
  type Collection,
  type EquipmentFeature,
  type LinkFeature,
  type MeasurementFeature,
  type PickedFeature,
} from './attribution-map';
import {
  basemapLayers,
  boundsOf,
  boxBetween,
  boxFeature,
  densityCollection,
  graticule,
  placesCollection,
  tileKind,
  type LonLatBox,
  type MapColours,
  type TileKind,
} from './map-style';

setWorkerUrl(workerUrl);
const protocol = new Protocol({ metadata: true });
addProtocol('pmtiles', protocol.tile);

export interface BasemapInfo {
  name: string;
  kind: TileKind;
  minZoom: number;
  maxZoom: number;
  /** The source layers of a vector archive, each drawn plainly. */
  layers: string[];
  /** Whom the basemap's data must be credited to, as the archive says. */
  attribution: string | null;
}

/** The basemap chosen in this session, kept for every map opened after it. */
let current: { info: BasemapInfo; url: string } | null = null;

export function currentBasemap(): BasemapInfo | null {
  return current?.info ?? null;
}

/** Reads a PMTiles archive from a local file; its tiles are read from the file as the map needs them. */
export async function openBasemap(file: File): Promise<BasemapInfo> {
  const archive = new PMTiles(new FileSource(file));
  const header = await archive.getHeader();
  const kind = tileKind(header.tileType);
  if (kind === 'unsupported') {
    throw new Error(`${file.name} holds tiles of a kind the map cannot draw; choose a vector or image basemap.`);
  }
  const metadata = (await archive.getMetadata()) as {
    vector_layers?: { id?: unknown }[];
    attribution?: unknown;
  } | null;
  protocol.add(archive);
  const info: BasemapInfo = {
    name: file.name,
    kind,
    minZoom: header.minZoom,
    maxZoom: header.maxZoom,
    layers: (metadata?.vector_layers ?? []).flatMap((l) => (typeof l.id === 'string' ? [l.id] : [])),
    attribution: typeof metadata?.attribution === 'string' ? metadata.attribution : null,
  };
  current = { info, url: `pmtiles://${archive.source.getKey()}` };
  return info;
}

const EMPTY = { type: 'FeatureCollection' as const, features: [] };
const PLACE_LAYERS = ['places-fill', 'places-line', 'places-point'];
const NONE: RowId = -1;

const isType = (...types: string[]) => ['in', ['geometry-type'], ['literal', types]];

function basemapSource(c: NonNullable<typeof current>): SourceSpecification {
  return c.info.kind === 'raster' ? { type: 'raster', url: c.url, tileSize: 256 } : { type: 'vector', url: c.url };
}

/** The background, the basemap chosen in this session and the graticule, under what a map draws. */
function baseStyle(colours: MapColours): { sources: StyleSpecification['sources']; layers: LayerSpecification[] } {
  const sources: StyleSpecification['sources'] = { graticule: { type: 'geojson', data: graticule() } };
  const layers: LayerSpecification[] = [
    { id: 'background', type: 'background', paint: { 'background-color': colours.background } },
  ];
  if (current !== null) {
    sources['basemap'] = basemapSource(current);
    layers.push(...(basemapLayers(current.info.kind, current.info.layers, colours) as LayerSpecification[]));
  }
  layers.push({
    id: 'graticule',
    type: 'line',
    source: 'graticule',
    paint: { 'line-color': colours.lines, 'line-width': 0.5, 'line-opacity': current === null ? 0.9 : 0.4 },
  });
  return { sources, layers };
}

function styleOf(colours: MapColours): StyleSpecification {
  const { sources, layers } = baseStyle(colours);
  sources['places'] = { type: 'geojson', data: EMPTY };
  sources['density'] = { type: 'geojson', data: EMPTY };
  sources['area'] = { type: 'geojson', data: EMPTY };
  layers.push(
    {
      id: 'density-fill',
      type: 'fill',
      source: 'density',
      paint: {
        'fill-color': colours.places,
        'fill-opacity': ['interpolate', ['linear'], ['get', 'weight'], 0, 0.12, 1, 0.8],
      },
    },
    {
      id: 'density-line',
      type: 'line',
      source: 'density',
      // Every cell, however light its fill, is outlined in the accent colour (WCAG 2.2 1.4.11).
      paint: { 'line-color': colours.places, 'line-width': 1, 'line-opacity': 0.9 },
    },
    {
      id: 'places-fill',
      type: 'fill',
      source: 'places',
      filter: isType('Polygon', 'MultiPolygon') as never,
      paint: { 'fill-color': colours.places, 'fill-opacity': 0.2 },
    },
    {
      id: 'places-line',
      type: 'line',
      source: 'places',
      filter: isType('LineString', 'MultiLineString', 'Polygon', 'MultiPolygon') as never,
      paint: { 'line-color': colours.places, 'line-width': 1.5 },
    },
    {
      id: 'places-point',
      type: 'circle',
      source: 'places',
      filter: isType('Point', 'MultiPoint') as never,
      paint: {
        'circle-color': colours.places,
        'circle-radius': 4,
        'circle-stroke-color': colours.background,
        'circle-stroke-width': 1,
      },
    },
    {
      id: 'selected-line',
      type: 'line',
      source: 'places',
      filter: ['==', ['get', 'rowId'], NONE],
      paint: { 'line-color': colours.selected, 'line-width': 3 },
    },
    {
      id: 'selected-point',
      type: 'circle',
      source: 'places',
      filter: ['all', isType('Point', 'MultiPoint'), ['==', ['get', 'rowId'], NONE]] as never,
      paint: {
        'circle-color': colours.selected,
        'circle-radius': 7,
        'circle-stroke-color': colours.background,
        'circle-stroke-width': 2,
      },
    },
    {
      id: 'area-fill',
      type: 'fill',
      source: 'area',
      paint: { 'fill-color': colours.area, 'fill-opacity': 0.08 },
    },
    {
      id: 'area-line',
      type: 'line',
      source: 'area',
      paint: { 'line-color': colours.area, 'line-width': 1.5, 'line-dasharray': [3, 2] },
    },
  );
  return { version: 8, sources, layers };
}

export interface MapEvents {
  /** A place was clicked. */
  select(rowId: RowId): void;
  /** A box was drawn. */
  area(box: LonLatBox): void;
  /** The places are drawn; `count` rows show in the current view. */
  rendered(count: number): void;
  /** The basemap's first tiles were read and drawn. */
  basemapLoaded(): void;
  /** The view settled at these bounds and zoom (after it loads and after each move). */
  view(bounds: LonLatBox, zoom: number): void;
}

export interface MapController {
  setPlaces(p: PlacesWindow | null, fit: boolean): void;
  /** Draws density cells, or none. */
  setDensity(d: DensityGrid | null): void;
  /** Moves the view to show a box. */
  fitBox(box: LonLatBox): void;
  setSelected(rowId: RowId | null): void;
  setDrawing(on: boolean): void;
  clearArea(): void;
  /** Draws the basemap chosen since the map was made. */
  refreshBasemap(): void;
  destroy(): void;
}

/**
 * A map with the controls every map has: zoom buttons, a scale and the basemap's credit. `credit`
 * shows the credit of the basemap chosen since, and `refreshBasemap` draws that basemap.
 */
function newMap(
  container: HTMLElement,
  style: StyleSpecification,
  colours: MapColours,
): { map: MapLibre; refreshBasemap: () => void } {
  const map = new MapLibre({
    container,
    style,
    center: [0, 20],
    zoom: 1,
    attributionControl: false,
    dragRotate: false,
    pitchWithRotate: false,
    renderWorldCopies: false,
  });
  map.addControl(new NavigationControl({ showCompass: false }), 'top-right');
  map.addControl(new ScaleControl({ unit: 'metric' }), 'bottom-left');
  let attribution: AttributionControl | null = null;
  const credit = () => {
    if (attribution !== null) map.removeControl(attribution);
    attribution = null;
    const text = current?.info.attribution;
    if (text) {
      attribution = new AttributionControl({ compact: true, customAttribution: text });
      map.addControl(attribution, 'bottom-right');
    }
  };
  credit();
  const refreshBasemap = () => {
    for (const layer of map.getStyle().layers.filter((l) => l.id.startsWith('basemap-'))) map.removeLayer(layer.id);
    if (map.getSource('basemap') !== undefined) map.removeSource('basemap');
    if (current === null) return;
    map.addSource('basemap', basemapSource(current));
    for (const layer of basemapLayers(current.info.kind, current.info.layers, colours)) {
      map.addLayer(layer as LayerSpecification, 'graticule');
    }
    map.setPaintProperty('graticule', 'line-opacity', 0.4);
    credit();
  };
  return { map, refreshBasemap };
}

export function createMap(container: HTMLElement, colours: MapColours, events: MapEvents): MapController {
  const { map, refreshBasemap } = newMap(container, styleOf(colours), colours);

  let loaded = false;
  let pending: { places: PlacesWindow | null; fit: boolean } | null = null;
  let drawing = false;
  /** Where a press began while drawing: a drag from it draws a box. */
  let start: [number, number] | null = null;
  let pressedAt: { x: number; y: number } | null = null;
  /** The first corner of a box drawn by clicking two opposite corners, the alternative to dragging. */
  let corner: [number, number] | null = null;

  const placesSource = () => map.getSource('places') as GeoJSONSource | undefined;
  const densitySource = () => map.getSource('density') as GeoJSONSource | undefined;
  const fitTo = (box: LonLatBox) =>
    map.fitBounds(
      [
        [box[0], box[1]],
        [box[2], box[3]],
      ],
      { padding: 40, maxZoom: 12, duration: 0 },
    );
  const reportView = () => {
    const b = map.getBounds();
    events.view([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()], map.getZoom());
  };
  const areaSource = () => map.getSource('area') as GeoJSONSource | undefined;

  const show = (p: PlacesWindow | null, fit: boolean) => {
    void placesSource()?.setData(placesCollection(p) as never);
    const box = fit ? boundsOf(p) : null;
    if (box !== null) fitTo(box);
    void map.once('idle', () => {
      const shown = new Set(map.queryRenderedFeatures({ layers: PLACE_LAYERS }).map((f) => f.properties['rowId']));
      events.rendered(shown.size);
    });
  };

  map.on('load', () => {
    loaded = true;
    if (pending !== null) show(pending.places, pending.fit);
    pending = null;
    reportView();
  });
  map.on('moveend', reportView);
  map.on('sourcedata', (e) => {
    if (e.sourceId === 'basemap' && e.isSourceLoaded && e.tile !== undefined) events.basemapLoaded();
  });

  const hits = (e: MapMouseEvent) =>
    map.queryRenderedFeatures(
      [
        [e.point.x - 4, e.point.y - 4],
        [e.point.x + 4, e.point.y + 4],
      ],
      { layers: PLACE_LAYERS },
    );
  map.on('click', (e) => {
    if (drawing) return;
    const rowId = hits(e)[0]?.properties['rowId'];
    if (typeof rowId === 'number') {
      events.select(rowId);
      return;
    }
    // A density cell zooms the view to it, where its rows can be told apart.
    const cell = map.queryRenderedFeatures(e.point, { layers: ['density-fill'] })[0]?.properties;
    if (cell !== undefined) fitTo([cell['west'], cell['south'], cell['east'], cell['north']] as LonLatBox);
  });
  map.on('mousemove', (e) => {
    const from = start ?? corner;
    if (drawing && from !== null) {
      void areaSource()?.setData(boxFeature(boxBetween(from, [e.lngLat.lng, e.lngLat.lat])) as never);
      return;
    }
    const cell = !drawing && map.queryRenderedFeatures(e.point, { layers: ['density-fill'] }).length > 0;
    map.getCanvas().style.cursor = drawing ? 'crosshair' : hits(e).length > 0 || cell ? 'pointer' : '';
  });
  map.on('mousedown', (e) => {
    if (!drawing) return;
    e.preventDefault();
    start = [e.lngLat.lng, e.lngLat.lat];
    pressedAt = { x: e.point.x, y: e.point.y };
  });
  map.on('mouseup', (e) => {
    if (!drawing || start === null) return;
    const here: [number, number] = [e.lngLat.lng, e.lngLat.lat];
    const dragged = pressedAt !== null && Math.hypot(e.point.x - pressedAt.x, e.point.y - pressedAt.y) > 4;
    const from = dragged ? start : corner;
    start = null;
    pressedAt = null;
    if (from === null) {
      // A click without a drag: the first corner of a box drawn by two clicks (WCAG 2.2 2.5.7).
      corner = here;
      return;
    }
    corner = null;
    const box = boxBetween(from, here);
    void areaSource()?.setData(boxFeature(box) as never);
    events.area(box);
  });

  return {
    setPlaces(p, fit) {
      if (loaded) show(p, fit);
      else pending = { places: p, fit };
    },
    setDensity(d) {
      const apply = () => void densitySource()?.setData(densityCollection(d) as never);
      if (loaded) apply();
      else void map.once('load', apply);
    },
    fitBox(box) {
      if (loaded) fitTo(box);
      else void map.once('load', () => fitTo(box));
    },
    setSelected(rowId) {
      const id = rowId ?? NONE;
      const apply = () => {
        map.setFilter('selected-line', ['==', ['get', 'rowId'], id]);
        map.setFilter('selected-point', ['all', isType('Point', 'MultiPoint'), ['==', ['get', 'rowId'], id]] as never);
      };
      if (loaded) apply();
      else void map.once('load', apply);
    },
    setDrawing(on) {
      drawing = on;
      start = null;
      pressedAt = null;
      corner = null;
      if (on) map.dragPan.disable();
      else map.dragPan.enable();
      map.getCanvas().style.cursor = on ? 'crosshair' : '';
    },
    clearArea() {
      void areaSource()?.setData(EMPTY as never);
    },
    refreshBasemap() {
      if (loaded) refreshBasemap();
      else void map.once('load', refreshBasemap);
    },
    destroy() {
      map.remove();
    },
  };
}

/** What the Attribution view's map draws (FR-MET-03, decision D-38). */
export interface AttributionMapData {
  measurements: Collection<MeasurementFeature>;
  links: Collection<LinkFeature>;
  equipment: Collection<EquipmentFeature>;
}

export interface AttributionMapEvents {
  /** A measurement was clicked; its key is `datasetId:rowId`. */
  pick(key: string): void;
  /** What was set last is drawn. */
  drawn(): void;
}

export interface AttributionMapController {
  /** Draws the measurements, the lines to their candidates and the equipment; moves to `fit` when given. */
  setData(d: AttributionMapData, fit: LonLatBox | null): void;
  /**
   * Marks the picked measurement, or none, with its lines, its circles and the sector upwind of it,
   * and moves to `box` when given.
   */
  setPicked(key: string | null, around: Collection<PickedFeature>, box: LonLatBox | null): void;
  /** Draws the basemap chosen since the map was made. */
  refreshBasemap(): void;
  destroy(): void;
}

const MEASURE_LAYERS = ['measure-attributed', 'measure-ambiguous', 'measure-unattributed'];
/** No measurement's key, which every one has a colon in. */
const NO_KEY = '';
const EQUIPMENT_ICON = 'tw-equipment';

const pickedFilter = (counted: boolean, key: string) =>
  ['all', ['==', ['get', 'counted'], counted], ['==', ['get', 'key'], key]] as never;

const PICKED_MARKS = ['picked-attributed', 'picked-ambiguous', 'picked-unattributed', 'picked-unattributed-dot'];

/** A measurement of a status, and with a key, only the measurement of that key. */
function statusFilter(status: string, key: string | null): never {
  const of = ['==', ['get', 'status'], status];
  return (key === null ? of : ['all', of, ['==', ['get', 'key'], key]]) as never;
}

/** The marks of the measurements by status, or with a key, of the one measurement of that key. */
function measureLayers(
  prefix: string,
  colours: MapColours,
  marks: AttributionColours,
  key: string | null,
): LayerSpecification[] {
  return [
    {
      id: `${prefix}-attributed`,
      type: 'circle',
      source: 'measurements',
      filter: statusFilter('attributed', key),
      paint: {
        'circle-color': marks.attributed,
        'circle-radius': 5,
        'circle-stroke-color': colours.background,
        'circle-stroke-width': 1.5,
      },
    },
    {
      id: `${prefix}-ambiguous`,
      type: 'circle',
      source: 'measurements',
      filter: statusFilter('ambiguous', key),
      paint: {
        'circle-color': colours.background,
        'circle-radius': 4.5,
        'circle-stroke-color': marks.ambiguous,
        'circle-stroke-width': 2.5,
      },
    },
    {
      id: `${prefix}-unattributed`,
      type: 'circle',
      source: 'measurements',
      filter: statusFilter('unattributed', key),
      paint: {
        'circle-color': colours.background,
        'circle-radius': 5,
        'circle-stroke-color': marks.unattributed,
        'circle-stroke-width': 2,
      },
    },
    {
      id: `${prefix}-unattributed-dot`,
      type: 'circle',
      source: 'measurements',
      filter: statusFilter('unattributed', key),
      paint: { 'circle-color': marks.unattributed, 'circle-radius': 2 },
    },
  ];
}

function attributionStyle(colours: MapColours, marks: AttributionColours): StyleSpecification {
  const { sources, layers } = baseStyle(colours);
  for (const name of ['equipment', 'picked', 'links', 'measurements']) sources[name] = { type: 'geojson', data: EMPTY };
  layers.push(
    {
      id: 'equipment-fill',
      type: 'fill',
      source: 'equipment',
      filter: isType('Polygon', 'MultiPolygon') as never,
      paint: { 'fill-color': marks.equipment, 'fill-opacity': 0.15 },
    },
    {
      id: 'equipment-line',
      type: 'line',
      source: 'equipment',
      filter: isType('LineString', 'MultiLineString', 'Polygon', 'MultiPolygon') as never,
      paint: { 'line-color': marks.equipment, 'line-width': 1.5 },
    },
    {
      id: 'upwind-fill',
      type: 'fill',
      source: 'picked',
      filter: ['==', ['get', 'part'], 'upwind'],
      paint: { 'fill-color': marks.upwind, 'fill-opacity': 0.12 },
    },
    {
      id: 'upwind-line',
      type: 'line',
      source: 'picked',
      filter: ['==', ['get', 'part'], 'upwind'],
      paint: { 'line-color': marks.upwind, 'line-width': 1 },
    },
    {
      id: 'picked-circles',
      type: 'line',
      source: 'picked',
      filter: ['in', ['get', 'part'], ['literal', ['radius', 'near']]] as never,
      paint: { 'line-color': marks.ruledOut, 'line-width': 1, 'line-dasharray': [4, 3] },
    },
    {
      id: 'links-ruled-out',
      type: 'line',
      source: 'links',
      filter: ['==', ['get', 'counted'], false],
      paint: { 'line-color': marks.ruledOut, 'line-width': 1, 'line-dasharray': [2, 2] },
    },
    {
      id: 'links-counted',
      type: 'line',
      source: 'links',
      filter: ['==', ['get', 'counted'], true],
      paint: { 'line-color': marks.counted, 'line-width': 1.25 },
    },
    {
      id: 'links-picked-ruled-out',
      type: 'line',
      source: 'links',
      filter: pickedFilter(false, NO_KEY),
      paint: { 'line-color': marks.ruledOut, 'line-width': 2.5, 'line-dasharray': [2, 1.5] },
    },
    {
      id: 'links-picked-counted',
      type: 'line',
      source: 'links',
      filter: pickedFilter(true, NO_KEY),
      paint: { 'line-color': marks.counted, 'line-width': 3 },
    },
    {
      id: 'equipment-point',
      type: 'symbol',
      source: 'equipment',
      filter: isType('Point', 'MultiPoint') as never,
      layout: { 'icon-image': EQUIPMENT_ICON, 'icon-allow-overlap': true, 'icon-ignore-placement': true },
    },
    // What became of a measurement is told by its shape as well as its colour (WCAG 2.2 1.4.1): a
    // disc when attributed, a ring when ambiguous, a ring round a dot when unattributed. The picked
    // one is drawn again on top, so another at the same point does not hide it.
    ...measureLayers('measure', colours, marks, null),
    ...measureLayers('picked', colours, marks, NO_KEY),
    {
      id: 'measure-picked',
      type: 'circle',
      source: 'measurements',
      filter: ['==', ['get', 'key'], NO_KEY],
      paint: {
        'circle-opacity': 0,
        'circle-radius': 10,
        'circle-stroke-color': marks.counted,
        'circle-stroke-width': 2,
      },
    },
  );
  return { version: 8, sources, layers };
}

export function createAttributionMap(
  container: HTMLElement,
  colours: MapColours,
  marks: AttributionColours,
  events: AttributionMapEvents,
): AttributionMapController {
  const { map, refreshBasemap } = newMap(container, attributionStyle(colours, marks), colours);
  // A point of equipment is a square, drawn at twice its size for sharp screens.
  map.on('styleimagemissing', (e) => {
    if (e.id === EQUIPMENT_ICON && !map.hasImage(EQUIPMENT_ICON)) {
      map.addImage(EQUIPMENT_ICON, squareIcon(20, 3, marks.equipment, colours.background), { pixelRatio: 2 });
    }
  });
  let loaded = false;
  /** What waits for the map to load, applied in the order it was asked for. */
  const waiting: (() => void)[] = [];
  const whenLoaded = (apply: () => void) => {
    if (loaded) apply();
    else waiting.push(apply);
  };
  map.on('load', () => {
    loaded = true;
    for (const apply of waiting.splice(0)) apply();
  });
  const source = (name: string) => map.getSource(name) as GeoJSONSource | undefined;
  const fitTo = (box: LonLatBox, maxZoom: number) =>
    map.fitBounds(
      [
        [box[0], box[1]],
        [box[2], box[3]],
      ],
      { padding: 40, maxZoom, duration: 0 },
    );
  const hits = (e: MapMouseEvent) =>
    map.queryRenderedFeatures(
      [
        [e.point.x - 4, e.point.y - 4],
        [e.point.x + 4, e.point.y + 4],
      ],
      { layers: MEASURE_LAYERS },
    );
  map.on('click', (e) => {
    const key = hits(e)[0]?.properties['key'];
    if (typeof key === 'string') events.pick(key);
  });
  map.on('mousemove', (e) => {
    map.getCanvas().style.cursor = hits(e).length > 0 ? 'pointer' : '';
  });

  return {
    setData(d, fit) {
      whenLoaded(() => {
        void source('equipment')?.setData(d.equipment as never);
        void source('links')?.setData(d.links as never);
        void source('measurements')?.setData(d.measurements as never);
        if (fit !== null) fitTo(fit, 15);
        void map.once('idle', () => events.drawn());
      });
    },
    setPicked(key, around, box) {
      whenLoaded(() => {
        const k = key ?? NO_KEY;
        map.setFilter('measure-picked', ['==', ['get', 'key'], k]);
        for (const id of PICKED_MARKS) {
          const status = id.replace(/^picked-/, '').replace(/-dot$/, '');
          map.setFilter(id, statusFilter(status, k));
        }
        map.setFilter('links-picked-counted', pickedFilter(true, k));
        map.setFilter('links-picked-ruled-out', pickedFilter(false, k));
        void source('picked')?.setData(around as never);
        if (box !== null) fitTo(box, 17);
      });
    },
    refreshBasemap() {
      whenLoaded(refreshBasemap);
    },
    destroy() {
      map.remove();
    },
  };
}
