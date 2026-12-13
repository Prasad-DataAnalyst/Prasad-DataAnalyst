/**
 * The Attribution view's map (FR-MET-03, SAD decision D-38), as plain functions so they can be
 * tested without a browser: the measurements as points by what became of them, a line from each to
 * the nearest point of each of its candidates, the equipment the locations datasets place, and for
 * a picked measurement the circles of the radius and the near distance and the sector upwind of it
 * where a farther candidate counts. The circles and the sector are drawn on the plane tangent to
 * the WGS 84 ellipsoid at the measurement, the plane the engine decides on, so a candidate drawn
 * inside them is one the engine found inside them.
 */
import type {
  AttributedRow,
  AttributionSettings,
  AttributionStatus,
  CandidateWind,
  DatasetId,
  Geometry,
  PlacesWindow,
  RowId,
} from '@tw/model';
import type { LonLatBox } from './map-style';

type Position = [number, number];

/** How a measurement row is named in the view and on the map. */
export function rowKey(r: { datasetId: DatasetId; rowId: RowId }): string {
  return `${r.datasetId}:${r.rowId}`;
}

/** The statuses a measurement can have on the map: one that is not placed has no point. */
export type PlacedStatus = Exclude<AttributionStatus, 'not-placed'>;

export interface MeasurementFeature {
  type: 'Feature';
  properties: { key: string; status: PlacedStatus };
  geometry: { type: 'Point'; coordinates: Position };
}

export interface LinkFeature {
  type: 'Feature';
  properties: { key: string; counted: boolean; wind: CandidateWind };
  geometry: { type: 'LineString'; coordinates: [Position, Position] };
}

export interface EquipmentFeature {
  type: 'Feature';
  properties: { datasetId: DatasetId; rowId: RowId };
  geometry: Geometry;
}

export interface Collection<F> {
  type: 'FeatureCollection';
  features: F[];
}

/** Each placed measurement as a point carrying its key and status. */
export function measurementCollection(rows: readonly AttributedRow[]): Collection<MeasurementFeature> {
  const features: MeasurementFeature[] = [];
  for (const r of rows) {
    if (r.at === null || r.status === 'not-placed') continue;
    features.push({
      type: 'Feature',
      properties: { key: rowKey(r), status: r.status },
      geometry: { type: 'Point', coordinates: [r.at[0], r.at[1]] },
    });
  }
  return { type: 'FeatureCollection', features };
}

/**
 * A candidate's nearest point as seen from the measurement: moved by whole turns of longitude to
 * lie within half a turn of it, so a line across the antimeridian is drawn short, not round the world.
 */
export function nearSide(at: Position, to: Position): Position {
  const turns = Math.round((at[0] - to[0]) / 360);
  return [turns === 0 ? to[0] : to[0] + 360 * turns, to[1]];
}

/** A line from each placed measurement to each of its listed candidates not at its very point. */
export function linkCollection(rows: readonly AttributedRow[]): Collection<LinkFeature> {
  const features: LinkFeature[] = [];
  for (const r of rows) {
    const at = r.at;
    if (at === null) continue;
    for (const c of r.candidates) {
      if (c.distance === 0) continue;
      features.push({
        type: 'Feature',
        properties: { key: rowKey(r), counted: c.counted, wind: c.wind },
        geometry: { type: 'LineString', coordinates: [[at[0], at[1]], nearSide(at, c.to)] },
      });
    }
  }
  return { type: 'FeatureCollection', features };
}

/** The rows of the locations datasets as the map placed them: the equipment. */
export function equipmentCollection(windows: readonly PlacesWindow[]): Collection<EquipmentFeature> {
  return {
    type: 'FeatureCollection',
    features: windows.flatMap((w) =>
      w.features.map((f): EquipmentFeature => ({
        type: 'Feature',
        properties: { datasetId: w.datasetId, rowId: f.rowId },
        geometry: f.geometry,
      })),
    ),
  };
}

const A = 6_378_137;
const F = 1 / 298.257223563;
const E2 = F * (2 - F);

/**
 * Metres in a degree of longitude and in one of latitude at a latitude, on the plane tangent to the
 * WGS 84 ellipsoid there, from its radii of curvature; null where a degree of longitude has no
 * length to speak of, at a pole.
 */
export function metresPerDegree(lat: number): { east: number; north: number } | null {
  const phi = (lat * Math.PI) / 180;
  const s = Math.sin(phi);
  const w = 1 - E2 * s * s;
  const east = ((A / Math.sqrt(w)) * Math.cos(phi) * Math.PI) / 180;
  const north = (((A * (1 - E2)) / (w * Math.sqrt(w))) * Math.PI) / 180;
  return east < 1e-3 ? null : { east, north };
}

/** The point `metres` from `at` at a bearing, in degrees clockwise from true north, on that plane. */
function offset(at: Position, scale: { east: number; north: number }, bearing: number, metres: number): Position {
  const b = (bearing * Math.PI) / 180;
  return [at[0] + (metres * Math.sin(b)) / scale.east, at[1] + (metres * Math.cos(b)) / scale.north];
}

/** A closed ring `metres` round a point, with `steps` sides. */
export function circleRing(at: Position, metres: number, steps = 72): Position[] | null {
  const scale = metresPerDegree(at[1]);
  if (scale === null) return null;
  const ring: Position[] = [];
  for (let k = 0; k < steps; k++) ring.push(offset(at, scale, (360 * k) / steps, metres));
  ring.push(ring[0] as Position);
  return ring;
}

/**
 * The closed ring of the part of the annulus between `near` and `radius` that lies within
 * `tolerance` degrees either side of the direction the wind blew from: where a candidate beyond the
 * near distance counts. With no near distance its inner edge is the point itself.
 */
export function upwindRing(
  at: Position,
  windFrom: number,
  tolerance: number,
  near: number,
  radius: number,
  steps = 24,
): Position[] | null {
  const scale = metresPerDegree(at[1]);
  if (scale === null) return null;
  const from = windFrom - tolerance;
  const span = 2 * tolerance;
  const ring: Position[] = [];
  for (let k = 0; k <= steps; k++) ring.push(offset(at, scale, from + (span * k) / steps, radius));
  if (near > 0) {
    for (let k = steps; k >= 0; k--) ring.push(offset(at, scale, from + (span * k) / steps, near));
  } else {
    ring.push([at[0], at[1]]);
  }
  ring.push(ring[0] as Position);
  return ring;
}

export interface PickedFeature {
  type: 'Feature';
  properties: { part: 'radius' | 'near' | 'upwind' };
  geometry: Geometry;
}

/**
 * What the map draws round a picked measurement: the circle of the radius, the circle of the near
 * distance and, when the row gives the wind, the sector upwind of it.
 */
export function pickedCollection(row: AttributedRow | null, s: AttributionSettings): Collection<PickedFeature> {
  const features: PickedFeature[] = [];
  const at = row?.at ?? null;
  if (row === null || at === null) return { type: 'FeatureCollection', features };
  const outer = circleRing(at, s.radius);
  if (outer !== null) features.push({ type: 'Feature', properties: { part: 'radius' }, geometry: line(outer) });
  const inner = s.near > 0 ? circleRing(at, s.near) : null;
  if (inner !== null) features.push({ type: 'Feature', properties: { part: 'near' }, geometry: line(inner) });
  const upwind = row.windFrom === null ? null : upwindRing(at, row.windFrom, s.windTolerance, s.near, s.radius);
  if (upwind !== null) {
    features.push({
      type: 'Feature',
      properties: { part: 'upwind' },
      geometry: { type: 'Polygon', coordinates: [upwind] },
    });
  }
  return { type: 'FeatureCollection', features };
}

function line(ring: Position[]): Geometry {
  return { type: 'LineString', coordinates: ring };
}

/** The box round the circle of the radius about a measurement, which the map moves to when it is picked. */
export function pickBox(row: AttributedRow, s: AttributionSettings): LonLatBox | null {
  const at = row.at;
  if (at === null) return null;
  const scale = metresPerDegree(at[1]);
  if (scale === null) return [at[0], at[1], at[0], at[1]];
  const dx = s.radius / scale.east;
  const dy = s.radius / scale.north;
  return [at[0] - dx, Math.max(at[1] - dy, -90), at[0] + dx, Math.min(at[1] + dy, 90)];
}

function grow(box: LonLatBox | null, p: Position): LonLatBox {
  return box === null
    ? [p[0], p[1], p[0], p[1]]
    : [Math.min(box[0], p[0]), Math.min(box[1], p[1]), Math.max(box[2], p[0]), Math.max(box[3], p[1])];
}

/**
 * The box the map first shows: round the placed measurements and the nearest points of their
 * candidates; null when no measurement is placed.
 */
export function attributionBounds(rows: readonly AttributedRow[]): LonLatBox | null {
  let box: LonLatBox | null = null;
  for (const r of rows) {
    const at = r.at;
    if (at === null) continue;
    box = grow(box, at);
    for (const c of r.candidates) box = grow(box, nearSide(at, c.to));
  }
  return box;
}

/** The colours the map draws what became of each measurement with, from the theme's tokens. */
export interface AttributionColours {
  attributed: string;
  ambiguous: string;
  unattributed: string;
  /** A line to a candidate that counts. */
  counted: string;
  /** A line to a candidate the wind rules out, and the circles round a picked measurement. */
  ruledOut: string;
  equipment: string;
  upwind: string;
}

export const LIGHT_ATTRIBUTION: AttributionColours = {
  attributed: '#1b7548',
  ambiguous: '#7f5200',
  unattributed: '#b3261e',
  counted: '#1b2430',
  ruledOut: '#5b6573',
  equipment: '#0f4c81',
  upwind: '#0f4c81',
};

/**
 * The theme's colours, from its custom properties where they are set. What became of a
 * measurement is a status, so it takes the status colours, and its shape says it too: a disc when
 * attributed, a ring when ambiguous, a ring round a dot when unattributed. Equipment is a square.
 */
export function attributionColours(read: (name: string) => string): AttributionColours {
  const token = (name: string, fallback: string) => read(name).trim() || fallback;
  return {
    attributed: token('--tw-ok', LIGHT_ATTRIBUTION.attributed),
    ambiguous: token('--tw-warn', LIGHT_ATTRIBUTION.ambiguous),
    unattributed: token('--tw-error', LIGHT_ATTRIBUTION.unattributed),
    counted: token('--tw-text', LIGHT_ATTRIBUTION.counted),
    ruledOut: token('--tw-text-muted', LIGHT_ATTRIBUTION.ruledOut),
    equipment: token('--tw-accent', LIGHT_ATTRIBUTION.equipment),
    upwind: token('--tw-accent', LIGHT_ATTRIBUTION.upwind),
  };
}

/** A colour of the theme as red, green and blue from 0 to 255; black for one it cannot read. */
export function rgbOf(colour: string): [number, number, number] {
  const c = colour.trim();
  const long = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(c);
  if (long !== null) return [parseInt(long[1] ?? '0', 16), parseInt(long[2] ?? '0', 16), parseInt(long[3] ?? '0', 16)];
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(c);
  if (short !== null) {
    const h = (x: string | undefined) => parseInt(`${x ?? '0'}${x ?? '0'}`, 16);
    return [h(short[1]), h(short[2]), h(short[3])];
  }
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(c);
  if (rgb !== null) {
    const v = (x: string | undefined) => Math.min(255, Number(x ?? '0'));
    return [v(rgb[1]), v(rgb[2]), v(rgb[3])];
  }
  return [0, 0, 0];
}

/**
 * A square marker as pixels, red, green, blue and alpha: `fill` inside a border `border` pixels wide
 * of `stroke`, `size` pixels a side. The map draws it for a point of equipment.
 */
export function squareIcon(
  size: number,
  border: number,
  fill: string,
  stroke: string,
): { width: number; height: number; data: Uint8Array } {
  const inside = rgbOf(fill);
  const edge = rgbOf(stroke);
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const onEdge = x < border || y < border || x >= size - border || y >= size - border;
      const [r, g, b] = onEdge ? edge : inside;
      const k = (y * size + x) * 4;
      data[k] = r;
      data[k + 1] = g;
      data[k + 2] = b;
      data[k + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}
