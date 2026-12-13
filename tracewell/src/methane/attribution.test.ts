/**
 * Attribution's arithmetic (FR-MET-03, SAD decision D-38), worked out by hand: the tangent plane's
 * scales against the ellipsoid's known lengths of a degree, distances to points, segments and
 * areas (a hole included, the antimeridian crossed), bearings, the wind, the candidates' order and
 * the status. The index of places is held to a search of every place. attribution.rs reproduces
 * the same cases.
 */
import { describe, expect, it } from 'vitest';
import type { AttributionSettings, Geometry } from '@tw/model';
import {
  PlaceIndex,
  angleBetween,
  attributeAt,
  bearingOf,
  boxOfParts,
  nearestOf,
  partsOf,
  planeAt,
  windDirection,
  type Place,
} from './attribution';

const SETTINGS: AttributionSettings = { radius: 200, near: 50, windTolerance: 45 };

let rows = 0;
function place(site: string, g: Geometry, asset: string | null = null, source: string | null = null): Place {
  const parts = partsOf(g);
  return {
    site,
    asset,
    source,
    identity: -1,
    datasetId: 'd1',
    rowId: rows++,
    parts,
    box: boxOfParts(parts) as [number, number, number, number],
  };
}

/** Places with their identities given as attribute's reader gives them, by their names. */
function indexOf(places: Place[], radius = SETTINGS.radius): PlaceIndex {
  const ids = new Map<string, number>();
  for (const p of places) {
    const key = JSON.stringify([p.site, p.asset, p.source]);
    if (!ids.has(key)) ids.set(key, ids.size);
    p.identity = ids.get(key) as number;
  }
  return new PlaceIndex(places, radius);
}

const point = (lon: number, lat: number): Geometry => ({ type: 'Point', coordinates: [lon, lat] });

describe('the tangent plane', () => {
  it('has the lengths of a degree of the WGS 84 ellipsoid', () => {
    const equator = planeAt(0, 0);
    // π/180 times a, and times a(1 − e²), at the equator.
    expect(equator.kx).toBeCloseTo(111319.490793, 5);
    expect(equator.ky).toBeCloseTo(110574.275822, 5);
    const sixty = planeAt(10, 60);
    expect(sixty.kx).toBeCloseTo(55800.001572, 5);
    expect(sixty.ky).toBeCloseTo(111412.287458, 5);
  });
});

describe('parts', () => {
  it('are taken in document order, without positions that are not finite or parts with none', () => {
    const g: Geometry = {
      type: 'GeometryCollection',
      geometries: [
        { type: 'Point', coordinates: [] },
        { type: 'MultiPoint', coordinates: [[1, 2], [3], [4, 5, 6]] },
        { type: 'LineString', coordinates: [] },
        {
          type: 'Polygon',
          coordinates: [
            [],
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 0],
            ],
          ],
        },
      ],
    };
    expect(partsOf(g)).toEqual([
      { kind: 'point', at: [1, 2] },
      { kind: 'point', at: [4, 5] },
      {
        kind: 'area',
        rings: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 0],
          ],
        ],
      },
    ]);
    expect(boxOfParts(partsOf(g))).toEqual([0, 0, 4, 5]);
    expect(boxOfParts([])).toBeNull();
  });
});

describe('the nearest point', () => {
  const o = planeAt(-2.1, 57.1);
  it('of a point is the point, at its distance and bearing', () => {
    const north = nearestOf(partsOf(point(-2.1, 57.101)), o);
    expect(Math.sqrt(north?.d2 ?? NaN)).toBeCloseTo(111.361665, 5);
    expect(bearingOf(north?.x ?? NaN, north?.y ?? NaN)).toBe(0);
    expect(north?.to).toEqual([-2.1, 57.101]);
    const east = nearestOf(partsOf(point(-2.099, 57.1)), o);
    expect(Math.sqrt(east?.d2 ?? NaN)).toBeCloseTo(60.609088, 5);
    expect(bearingOf(east?.x ?? NaN, east?.y ?? NaN)).toBeCloseTo(90, 12);
  });

  it('of a segment can be within it, its longitude and latitude in proportion', () => {
    const line: Geometry = {
      type: 'LineString',
      coordinates: [
        [-2.102, 57.101],
        [-2.098, 57.101],
      ],
    };
    const n = nearestOf(partsOf(line), o);
    expect(n?.to[0]).toBeCloseTo(-2.1, 12);
    expect(n?.to[1]).toBeCloseTo(57.101, 12);
    expect(Math.sqrt(n?.d2 ?? NaN)).toBeCloseTo(111.361665, 5);
  });

  it('of an area around the point is the point itself, at 0 m, unless the point is in a hole', () => {
    const ring = [
      [-2.11, 57.09],
      [-2.09, 57.09],
      [-2.09, 57.11],
      [-2.11, 57.11],
      [-2.11, 57.09],
    ];
    const hole = [
      [-2.101, 57.099],
      [-2.099, 57.099],
      [-2.099, 57.101],
      [-2.101, 57.101],
      [-2.101, 57.099],
    ];
    expect(nearestOf(partsOf({ type: 'Polygon', coordinates: [ring] }), o)).toEqual({
      d2: 0,
      x: 0,
      y: 0,
      to: [-2.1, 57.1],
    });
    const holed = nearestOf(partsOf({ type: 'Polygon', coordinates: [ring, hole] }), o);
    // The hole's nearest edge is 0.001° of longitude away, to the east or the west.
    expect(Math.sqrt(holed?.d2 ?? NaN)).toBeCloseTo(60.609088, 5);
    // A ring that is not closed is closed by its last edge.
    const open = nearestOf(partsOf({ type: 'Polygon', coordinates: [ring.slice(0, 4)] }), o);
    expect(open?.d2).toBe(0);
  });

  it('of a line across the antimeridian keeps the line whole', () => {
    const across = planeAt(-179.9995, 0);
    const line: Geometry = {
      type: 'LineString',
      coordinates: [
        [179.998, 0],
        [179.999, 0],
      ],
    };
    const n = nearestOf(partsOf(line), across);
    expect(n?.to).toEqual([179.999, 0]);
    // 0.0015° of longitude at the equator, to the west.
    expect(Math.sqrt(n?.d2 ?? NaN)).toBeCloseTo(166.979236, 5);
    expect(bearingOf(n?.x ?? NaN, n?.y ?? NaN)).toBeCloseTo(270, 12);
    const p = nearestOf(partsOf(point(179.9995, 0)), across);
    expect(Math.sqrt(p?.d2 ?? NaN)).toBeCloseTo(111.319491, 5);
  });

  it('is the first of equally near points, and none for no position', () => {
    const two: Geometry = {
      type: 'MultiPoint',
      coordinates: [
        [0.5, 0],
        [-0.5, 0],
      ],
    };
    expect(nearestOf(partsOf(two), planeAt(0, 0))?.to).toEqual([0.5, 0]);
    expect(nearestOf([], o)).toBeNull();
  });
});

describe('bearings and the wind', () => {
  it('are degrees clockwise from north, and the angle between two of them at most 180', () => {
    expect(bearingOf(-1, -1)).toBeCloseTo(225, 12);
    expect(bearingOf(0, -1)).toBeCloseTo(180, 12);
    expect(bearingOf(-1, 0)).toBeCloseTo(270, 12);
    expect(bearingOf(0, 1)).toBe(0);
    // Due north of a −0 offset is 0, not −0, as the native engine writes it.
    expect(Object.is(bearingOf(-0, 1), 0)).toBe(true);
    // A hair west of north rounds to 360, which is north.
    expect(bearingOf(-1e-300, 1)).toBe(0);
    expect(angleBetween(350, 10)).toBe(20);
    expect(angleBetween(90, 270)).toBe(180);
    expect(windDirection(360)).toBe(360);
    expect(windDirection(0)).toBe(0);
    expect(windDirection(-1)).toBeNull();
    expect(windDirection(361)).toBeNull();
    expect(windDirection('270')).toBeNull();
    expect(windDirection(null)).toBeNull();
  });
});

describe('attributing a measurement', () => {
  const at: [number, number] = [-2.1, 57.1];

  it('to the one site whose candidates count, naming the asset and source they share', () => {
    const index = indexOf([
      place('North', point(-2.1, 57.1012), 'Compressor 1', 'K-101 seal'),
      place('North', point(-2.1, 57.1014), 'Compressor 1'),
    ]);
    const a = attributeAt(at, null, SETTINGS, index);
    expect(a).toMatchObject({ status: 'attributed', site: 'North', asset: 'Compressor 1', source: null, counted: 2 });
    expect(a.candidates.map((c) => [c.place.source, c.wind, c.counted])).toEqual([
      ['K-101 seal', 'no-wind', true],
      [null, 'no-wind', true],
    ]);
    // One source alone is named with its asset.
    const one = attributeAt(at, null, SETTINGS, indexOf([place('North', point(-2.1, 57.1012), 'C1', 'K-101 seal')]));
    expect(one).toMatchObject({ status: 'attributed', site: 'North', asset: 'C1', source: 'K-101 seal' });
    // A source at the site itself has no asset; with the site's own place, only the site is shared.
    const site = attributeAt(
      at,
      null,
      SETTINGS,
      indexOf([place('North', point(-2.1, 57.1012), null, 'Tank'), place('North', point(-2.1, 57.1015))]),
    );
    expect(site).toMatchObject({ status: 'attributed', site: 'North', asset: null, source: null });
  });

  it('as ambiguous between two sites, and unattributed when no candidate counts', () => {
    const index = indexOf([place('North', point(-2.1, 57.1012)), place('South', point(-2.1, 57.0985))]);
    expect(attributeAt(at, null, SETTINGS, index)).toMatchObject({ status: 'ambiguous', site: null, counted: 2 });
    // The wind blew from the north: South, 167 m downwind, is ruled out; North, 134 m, is upwind.
    const north = attributeAt(at, 0, SETTINGS, index);
    expect(north).toMatchObject({ status: 'attributed', site: 'North', counted: 1 });
    expect(north.candidates.map((c) => [c.place.site, c.wind, c.offWind])).toEqual([
      ['North', 'upwind', 0],
      ['South', 'not-upwind', 180],
    ]);
    // From the east: both lie 90° off the wind, beyond the tolerance and the near distance.
    expect(attributeAt(at, 90, SETTINGS, index)).toMatchObject({ status: 'unattributed', counted: 0 });
    // Within the near distance a candidate counts whatever the wind.
    expect(attributeAt(at, 90, { ...SETTINGS, near: 150 }, index)).toMatchObject({
      status: 'attributed',
      site: 'North',
    });
    expect(attributeAt(at, 90, { ...SETTINGS, near: 170 }, index)).toMatchObject({ status: 'ambiguous' });
    // Nothing within the radius.
    expect(attributeAt(at, null, { ...SETTINGS, radius: 100, near: 50 }, indexOf([...index.places], 100))).toEqual({
      status: 'unattributed',
      site: null,
      asset: null,
      source: null,
      candidates: [],
      counted: 0,
    });
  });

  it('lists each site, asset or source once, at its nearest row, by distance and then by name', () => {
    const index = indexOf([
      place('B', point(-2.1, 57.1013)),
      place('A', point(-2.1, 57.0987)),
      place('A', point(-2.1, 57.1011)),
      place('C', point(-2.1, 57.1011)),
    ]);
    const a = attributeAt(at, null, SETTINGS, index);
    expect(a.candidates.map((c) => [c.place.site, c.place.rowId])).toEqual([
      ['A', index.places[2]?.rowId],
      ['C', index.places[3]?.rowId],
      ['B', index.places[0]?.rowId],
    ]);
    expect(a.candidates[0]?.bearing).toBe(0);
  });

  it('finds through the index exactly what a search of every place finds', () => {
    // A small generator, so the places are the same at every run.
    let seed = 7;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const places: Place[] = [];
    for (let i = 0; i < 400; i++) {
      const lon = -2.1 + (next() - 0.5) * 0.02;
      const lat = 57.1 + (next() - 0.5) * 0.01;
      const kind = i % 3;
      const g: Geometry =
        kind === 0
          ? point(lon, lat)
          : kind === 1
            ? {
                type: 'LineString',
                coordinates: [
                  [lon, lat],
                  [lon + 0.002, lat + 0.001],
                ],
              }
            : {
                type: 'Polygon',
                coordinates: [
                  [
                    [lon, lat],
                    [lon + 0.001, lat],
                    [lon, lat + 0.001],
                    [lon, lat],
                  ],
                ],
              };
      places.push(place(`Site ${i}`, g));
    }
    const radius = 300;
    const index = indexOf(places, radius);
    for (let m = 0; m < 200; m++) {
      const p: [number, number] = [-2.1 + (next() - 0.5) * 0.02, 57.1 + (next() - 0.5) * 0.01];
      const o = planeAt(p[0], p[1]);
      const all = places
        .map((q) => ({ q, n: nearestOf(q.parts, o) }))
        .filter(({ n }) => n !== null && Math.sqrt(n.d2) <= radius)
        .map(({ q }) => q.site)
        .sort();
      const found = attributeAt(p, null, { radius, near: 0, windTolerance: 45 }, index)
        .candidates.map((c) => c.place.site)
        .sort();
      expect(found).toEqual(all);
    }
  });
});
