/**
 * Attributing a measurement that names no site to the sites, assets and sources placed near it
 * (FR-MET-03, SAD decision D-38).
 *
 * Distances and bearings are worked out on the plane tangent to the WGS 84 ellipsoid at the
 * measurement's point, with the ellipsoid's radii of curvature there: at 57° N this is within a
 * centimetre of the distance on the ellipsoid at 200 m, 1.2 m at 5 km and 0.24% at the largest
 * radius, 50 km (the register of calculation methods, tangent-plane, holds the reference cases).
 * It needs only the sine, cosine and arctangent that both engines compute to the same bits
 * (decision D-15), so attribution.rs gives the same answers. A place is its row's whole geometry:
 * a point, a line such as a pipeline, or an area such as a site's boundary, which is 0 m from a
 * measurement inside it. A line or an area is moved by whole turns of longitude as one, so it keeps
 * its shape across the antimeridian; its segments run straight in longitude and latitude, as the
 * map draws them.
 */
import { EXACT_PI, exactAtan2, exactCos, exactSin } from '@tw/geo';
import type {
  AttributionSettings,
  AttributionStatus,
  CandidateWind,
  DatasetId,
  Geometry,
  Position,
  RowId,
} from '@tw/model';

/** WGS 84: the semi-major axis in metres, the flattening and the square of the eccentricity. */
const A = 6378137;
const F = 1 / 298.257223563;
const E2 = F * (2 - F);
/** Metres in a degree of latitude where a degree is shortest, at the equator: a(1 − e²)·π/180. */
const MIN_METRES_PER_DEGREE = (A * (1 - E2) * EXACT_PI) / 180;
/** A place whose latitudes span more bands than this is checked for every measurement. */
const MAX_PLACE_BANDS = 1024;

/** WGS 84 longitude and latitude. */
export type LonLat = [number, number];

/** A geometry's parts, each position as WGS 84 longitude and latitude. */
export type Part = { kind: 'point'; at: LonLat } | { kind: 'line'; at: LonLat[] } | { kind: 'area'; rings: LonLat[][] };

function lonLat(p: Position): LonLat | null {
  const x = p[0];
  const y = p[1];
  return typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}

function positions(ps: readonly Position[]): LonLat[] {
  const out: LonLat[] = [];
  for (const p of ps) {
    const q = lonLat(p);
    if (q !== null) out.push(q);
  }
  return out;
}

/**
 * The points, lines and areas of a geometry, in document order, members of a collection included;
 * a position without a finite longitude and latitude is left out, and a part without a position.
 */
export function partsOf(g: Geometry, out: Part[] = []): Part[] {
  const line = (ps: readonly Position[]) => {
    const at = positions(ps);
    if (at.length > 0) out.push({ kind: 'line', at });
  };
  const area = (rs: readonly Position[][]) => {
    const rings = rs.map(positions).filter((r) => r.length > 0);
    if (rings.length > 0) out.push({ kind: 'area', rings });
  };
  switch (g.type) {
    case 'Point': {
      const q = lonLat(g.coordinates);
      if (q !== null) out.push({ kind: 'point', at: q });
      break;
    }
    case 'MultiPoint':
      for (const p of g.coordinates) {
        const q = lonLat(p);
        if (q !== null) out.push({ kind: 'point', at: q });
      }
      break;
    case 'LineString':
      line(g.coordinates);
      break;
    case 'MultiLineString':
      for (const l of g.coordinates) line(l);
      break;
    case 'Polygon':
      area(g.coordinates);
      break;
    case 'MultiPolygon':
      for (const a of g.coordinates) area(a);
      break;
    case 'GeometryCollection':
      for (const m of g.geometries) partsOf(m, out);
      break;
  }
  return out;
}

/** [west, south, east, north] of the parts' positions; null when they have none. */
export function boxOfParts(parts: readonly Part[]): [number, number, number, number] | null {
  let box: [number, number, number, number] | null = null;
  const add = (p: LonLat) => {
    if (box === null) {
      box = [p[0], p[1], p[0], p[1]];
      return;
    }
    if (p[0] < box[0]) box[0] = p[0];
    if (p[1] < box[1]) box[1] = p[1];
    if (p[0] > box[2]) box[2] = p[0];
    if (p[1] > box[3]) box[3] = p[1];
  };
  for (const part of parts) {
    if (part.kind === 'point') add(part.at);
    else if (part.kind === 'line') part.at.forEach(add);
    else for (const ring of part.rings) ring.forEach(add);
  }
  return box;
}

/** The plane tangent to the ellipsoid at a point: metres east per degree of longitude, north per degree of latitude. */
export interface Plane {
  lon: number;
  lat: number;
  kx: number;
  ky: number;
}

export function planeAt(lon: number, lat: number): Plane {
  const phi = (lat * EXACT_PI) / 180;
  const s = exactSin(phi);
  const w = 1 - E2 * s * s;
  const root = Math.sqrt(w);
  // The radii of curvature in the prime vertical and in the meridian.
  const n = A / root;
  const m = (A * (1 - E2)) / (w * root);
  return { lon, lat, kx: (EXACT_PI / 180) * n * exactCos(phi), ky: (EXACT_PI / 180) * m };
}

/** A difference of longitudes brought within half a turn. */
function wrap(d: number): number {
  return d > 180 ? d - 360 : d < -180 ? d + 360 : d;
}

/** The nearest point of a place to a plane's origin: its square distance, plane position and longitude and latitude. */
export interface Nearest {
  d2: number;
  x: number;
  y: number;
  to: LonLat;
}

function same(a: LonLat, b: LonLat): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

/** Whether the plane's origin is inside an area, by the even-odd rule over all its rings' edges. */
function inside(rings: readonly LonLat[][], xy: (p: LonLat) => [number, number]): boolean {
  let c = false;
  for (const ring of rings) {
    const n = ring.length;
    if (n < 2) continue;
    const edges = same(ring[0] as LonLat, ring[n - 1] as LonLat) ? n - 1 : n;
    for (let i = 0; i < edges; i++) {
      const [ax, ay] = xy(ring[i] as LonLat);
      const [bx, by] = xy(ring[(i + 1) % n] as LonLat);
      if (ay > 0 !== by > 0 && 0 < ((bx - ax) * -ay) / (by - ay) + ax) c = !c;
    }
  }
  return c;
}

/**
 * The nearest point of a place's parts to the plane's origin, the measurement's point: a point
 * itself, the nearest point of a segment, or the origin when it is inside an area. Parts are taken
 * in order and a nearer point replaces a farther one, so of equally near points the first is kept.
 * Null for parts with no position.
 */
export function nearestOf(parts: readonly Part[], o: Plane): Nearest | null {
  // Declared so, the closure's assignments are not narrowed away.
  let best = null as Nearest | null;
  const consider = (d2: number, x: number, y: number, to: LonLat) => {
    if (best === null || d2 < best.d2) best = { d2, x, y, to };
  };
  const segment = (a: LonLat, b: LonLat, xy: (p: LonLat) => [number, number]) => {
    const [ax, ay] = xy(a);
    const [bx, by] = xy(b);
    const dx = bx - ax;
    const dy = by - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 === 0 ? 0 : -(ax * dx + ay * dy) / l2;
    if (t <= 0) consider(ax * ax + ay * ay, ax, ay, a);
    else if (t >= 1) consider(bx * bx + by * by, bx, by, b);
    else {
      const x = ax + t * dx;
      const y = ay + t * dy;
      consider(x * x + y * y, x, y, [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]);
    }
  };
  for (const part of parts) {
    if (best !== null && best.d2 === 0) break;
    if (part.kind === 'point') {
      const x = wrap(part.at[0] - o.lon) * o.kx;
      const y = (part.at[1] - o.lat) * o.ky;
      consider(x * x + y * y, x, y, part.at);
      continue;
    }
    // The part moves as one, by the whole turns that bring its first position nearest the origin.
    const first = (part.kind === 'line' ? part.at[0] : (part.rings[0] as LonLat[])[0]) as LonLat;
    const lf = first[0];
    const df = wrap(lf - o.lon);
    const xy = (p: LonLat): [number, number] => [(df + (p[0] - lf)) * o.kx, (p[1] - o.lat) * o.ky];
    if (part.kind === 'area' && inside(part.rings, xy)) {
      consider(0, 0, 0, [o.lon, o.lat]);
      continue;
    }
    const sequences = part.kind === 'line' ? [part.at] : part.rings;
    for (const seq of sequences) {
      const n = seq.length;
      if (n === 1) {
        const [x, y] = xy(seq[0] as LonLat);
        consider(x * x + y * y, x, y, seq[0] as LonLat);
        continue;
      }
      for (let i = 0; i + 1 < n; i++) segment(seq[i] as LonLat, seq[i + 1] as LonLat, xy);
      if (part.kind === 'area' && !same(seq[0] as LonLat, seq[n - 1] as LonLat)) {
        segment(seq[n - 1] as LonLat, seq[0] as LonLat, xy);
      }
    }
  }
  return best;
}

/** Degrees clockwise from true north of a plane position seen from the origin, in [0, 360); 0, never −0. */
export function bearingOf(x: number, y: number): number {
  let b = (exactAtan2(x, y) * 180) / EXACT_PI;
  if (b < 0) b += 360;
  if (b >= 360) b -= 360;
  return b === 0 ? 0 : b;
}

/** Degrees, 0 to 180, between two directions. */
export function angleBetween(a: number, b: number): number {
  const d = Math.abs(a - b);
  return d > 180 ? 360 - d : d;
}

/** A direction the wind blew from, as a row gives it: a number from 0 to 360, or null. */
export function windDirection(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 360 ? v : null;
}

/** A row of a locations dataset that places a site, an asset or a source. */
export interface Place {
  site: string;
  asset: string | null;
  source: string | null;
  /** The index of its site, asset or source among the distinct ones the places name. */
  identity: number;
  datasetId: DatasetId;
  rowId: RowId;
  parts: Part[];
  box: [number, number, number, number];
}

/** How far, in degrees, a longitude is from the nearest of a range's, going either way round. */
function longitudeGap(lon: number, west: number, east: number): number {
  const span = east - west;
  if (span >= 360) return 0;
  const u = (((lon - west) % 360) + 360) % 360;
  if (u <= span) return 0;
  return Math.min(u - span, 360 - u);
}

/**
 * The places a measurement could be within the radius of, found by bands of latitude; a box test
 * leaves out places whose every point is farther, with a margin, so the exact distance decides.
 */
export class PlaceIndex {
  private readonly reach: number;
  private readonly bands = new Map<number, number[]>();
  private readonly wide: number[] = [];
  private readonly seen: Int32Array;
  private visit = 0;

  constructor(
    readonly places: readonly Place[],
    readonly radius: number,
  ) {
    this.reach = (radius / MIN_METRES_PER_DEGREE) * (1 + 1e-6) + 1e-9;
    this.seen = new Int32Array(places.length);
    places.forEach((p, i) => {
      const lo = Math.floor(p.box[1] / this.reach);
      const hi = Math.floor(p.box[3] / this.reach);
      if (hi - lo > MAX_PLACE_BANDS) {
        this.wide.push(i);
        return;
      }
      for (let b = lo; b <= hi; b++) {
        const list = this.bands.get(b);
        if (list === undefined) this.bands.set(b, [i]);
        else list.push(i);
      }
    });
  }

  /** The indices of the places that may be within the radius of the plane's origin, in ascending order. */
  near(o: Plane): number[] {
    this.visit++;
    const found: number[] = [];
    const take = (i: number) => {
      if (this.seen[i] === this.visit) return;
      this.seen[i] = this.visit;
      const [west, south, east, north] = (this.places[i] as Place).box;
      if (south - o.lat > this.reach || o.lat - north > this.reach) return;
      if (longitudeGap(o.lon, west, east) * o.kx > this.radius * (1 + 1e-6) + 1e-6) return;
      found.push(i);
    };
    const lo = Math.floor((o.lat - this.reach) / this.reach);
    const hi = Math.floor((o.lat + this.reach) / this.reach);
    for (let b = lo; b <= hi; b++) this.bands.get(b)?.forEach(take);
    this.wide.forEach(take);
    return found.sort((a, b) => a - b);
  }
}

/** A candidate for a measurement, before it is listed. */
export interface Candidate {
  place: Place;
  distance: number;
  bearing: number | null;
  offWind: number | null;
  wind: CandidateWind;
  counted: boolean;
  to: LonLat;
}

/** What a measurement is attributed to: its status, the names every counted candidate shares, and its candidates. */
export interface RowAttribution {
  status: Exclude<AttributionStatus, 'not-placed'>;
  site: string | null;
  asset: string | null;
  source: string | null;
  /** Every candidate within the radius, the nearest first. */
  candidates: Candidate[];
  counted: number;
}

function compareNames(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a < b ? -1 : 1;
}

/** A candidate's place in the hierarchy: its site, then its asset (null for none) and source when it names them. */
function pathOf(p: Place): (string | null)[] {
  if (p.source !== null) return [p.site, p.asset, p.source];
  if (p.asset !== null) return [p.site, p.asset];
  return [p.site];
}

/**
 * Attributes a measurement at a point, with the direction the wind blew from or null, to the
 * places within the radius: each site, asset or source once, at the nearest of the rows that place
 * it (of equally near rows, the first). A candidate counts within the near distance whatever the
 * wind; beyond it, when the measurement gives no wind, or when it lies within the wind tolerance of
 * the direction the wind blew from. The measurement is attributed to the deepest site, asset or
 * source every counted candidate shares, is ambiguous when they are at two or more sites, and is
 * unattributed when none counts.
 */
export function attributeAt(
  at: LonLat,
  windFrom: number | null,
  settings: AttributionSettings,
  index: PlaceIndex,
): RowAttribution {
  const o = planeAt(at[0], at[1]);
  const best = new Map<number, { place: Place; d: number; nearest: Nearest }>();
  for (const i of index.near(o)) {
    const place = index.places[i] as Place;
    const nearest = nearestOf(place.parts, o);
    if (nearest === null) continue;
    const d = Math.sqrt(nearest.d2);
    if (Number.isNaN(d) || d > settings.radius) continue;
    const kept = best.get(place.identity);
    if (kept === undefined || d < kept.d) best.set(place.identity, { place, d, nearest });
  }
  const candidates: Candidate[] = [];
  for (const { place, d, nearest } of best.values()) {
    const bearing = nearest.d2 === 0 ? null : bearingOf(nearest.x, nearest.y);
    const offWind = bearing !== null && windFrom !== null ? angleBetween(bearing, windFrom) : null;
    let wind: CandidateWind;
    if (d <= settings.near) wind = 'near';
    else if (windFrom === null) wind = 'no-wind';
    else if (offWind !== null && offWind <= settings.windTolerance) wind = 'upwind';
    else wind = 'not-upwind';
    candidates.push({ place, distance: d, bearing, offWind, wind, counted: wind !== 'not-upwind', to: nearest.to });
  }
  candidates.sort(
    (p, q) =>
      p.distance - q.distance ||
      compareNames(p.place.site, q.place.site) ||
      compareNames(p.place.asset, q.place.asset) ||
      compareNames(p.place.source, q.place.source),
  );
  let shared: (string | null)[] | null = null;
  let counted = 0;
  for (const c of candidates) {
    if (!c.counted) continue;
    counted++;
    const path = pathOf(c.place);
    if (shared === null) {
      shared = path;
      continue;
    }
    let k = 0;
    while (k < shared.length && k < path.length && shared[k] === path[k]) k++;
    shared = shared.slice(0, k);
  }
  if (shared === null) return { status: 'unattributed', site: null, asset: null, source: null, candidates, counted };
  if (shared.length === 0) return { status: 'ambiguous', site: null, asset: null, source: null, candidates, counted };
  return {
    status: 'attributed',
    site: shared[0] as string,
    asset: shared.length > 1 ? (shared[1] as string | null) : null,
    source: shared.length > 2 ? (shared[2] as string | null) : null,
    candidates,
    counted,
  };
}
