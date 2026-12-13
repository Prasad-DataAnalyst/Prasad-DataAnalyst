import { describe, expect, it } from 'vitest';
import type { AttributedRow, AttributionCandidate, AttributionSettings, PlacesWindow } from '@tw/model';
import {
  LIGHT_ATTRIBUTION,
  attributionBounds,
  attributionColours,
  circleRing,
  equipmentCollection,
  linkCollection,
  measurementCollection,
  metresPerDegree,
  nearSide,
  pickBox,
  pickedCollection,
  rgbOf,
  rowKey,
  squareIcon,
  upwindRing,
} from './attribution-map';

const SETTINGS: AttributionSettings = { radius: 200, near: 50, windTolerance: 45 };

function candidate(over: Partial<AttributionCandidate>): AttributionCandidate {
  return {
    site: 'North',
    asset: null,
    source: null,
    datasetId: 'loc',
    rowId: 0,
    distance: 100,
    bearing: 0,
    offWind: null,
    wind: 'no-wind',
    counted: true,
    to: [-2.1, 57.1],
    ...over,
  };
}

function row(over: Partial<AttributedRow>): AttributedRow {
  return {
    datasetId: 'plumes',
    rowId: 0,
    status: 'attributed',
    site: 'North',
    asset: null,
    source: null,
    windFrom: null,
    at: [-2.1, 57.0991],
    candidates: [],
    candidateCount: 0,
    countedCount: 0,
    ...over,
  };
}

/** Metres east and north from a point to another, on the plane tangent at the first. */
function metres(from: [number, number], to: [number, number]): [number, number] {
  const scale = metresPerDegree(from[1]);
  if (scale === null) throw new Error('no plane at a pole');
  return [(to[0] - from[0]) * scale.east, (to[1] - from[1]) * scale.north];
}

describe('the measurements and their lines', () => {
  it('keys a row by its dataset and row', () => {
    expect(rowKey({ datasetId: 'plumes', rowId: 7 })).toBe('plumes:7');
  });

  it('draws each placed measurement as a point with its status, and none for a row not placed', () => {
    const rows = [
      row({ rowId: 0, status: 'attributed' }),
      row({ rowId: 1, status: 'ambiguous', site: null, at: [-2, 57] }),
      row({ rowId: 2, status: 'not-placed', site: null, at: null }),
      row({ rowId: 3, status: 'unattributed', site: null, at: [-2.2, 57.2] }),
    ];
    expect(measurementCollection(rows)).toEqual({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { key: 'plumes:0', status: 'attributed' },
          geometry: { type: 'Point', coordinates: [-2.1, 57.0991] },
        },
        {
          type: 'Feature',
          properties: { key: 'plumes:1', status: 'ambiguous' },
          geometry: { type: 'Point', coordinates: [-2, 57] },
        },
        {
          type: 'Feature',
          properties: { key: 'plumes:3', status: 'unattributed' },
          geometry: { type: 'Point', coordinates: [-2.2, 57.2] },
        },
      ],
    });
  });

  it('draws a line to each candidate, counted or ruled out, but none to one at the point itself', () => {
    const r = row({
      candidates: [
        candidate({ distance: 0, to: [-2.1, 57.0991], wind: 'near' }),
        candidate({ site: 'South', counted: false, wind: 'not-upwind', to: [-2.1, 57.0985] }),
        candidate({ wind: 'upwind', to: [-2.1, 57.1] }),
      ],
    });
    const links = linkCollection([r, row({ rowId: 1, at: null, status: 'not-placed' })]);
    expect(links.features.map((f) => f.properties)).toEqual([
      { key: 'plumes:0', counted: false, wind: 'not-upwind' },
      { key: 'plumes:0', counted: true, wind: 'upwind' },
    ]);
    expect(links.features[0]?.geometry.coordinates).toEqual([
      [-2.1, 57.0991],
      [-2.1, 57.0985],
    ]);
  });

  it('draws a line across the antimeridian short, not round the world', () => {
    expect(nearSide([179.9, 10], [-179.95, 10])).toEqual([expect.closeTo(180.05, 10), 10]);
    expect(nearSide([-179.9, -5], [179.95, -5])).toEqual([expect.closeTo(-180.05, 10), -5]);
    expect(nearSide([3, 50], [3.5, 50.1])).toEqual([3.5, 50.1]);
    expect(nearSide([0, 0], [180, 0])).toEqual([180, 0]);
    const links = linkCollection([row({ at: [179.9, 10], candidates: [candidate({ to: [-179.95, 10] })] })]);
    expect(links.features[0]?.geometry.coordinates[1]?.[0]).toBeCloseTo(180.05, 10);
  });

  it('draws the equipment of every locations dataset as the map placed it', () => {
    const window = (datasetId: string, rowIds: number[]): PlacesWindow => ({
      datasetId,
      stage: 'working',
      crs: 'EPSG:4326',
      source: { x: 'lon', y: 'lat' },
      transformed: false,
      unplaced: null,
      rows: rowIds.length,
      placed: rowIds.length,
      matched: rowIds.length,
      features: rowIds.map((rowId) => ({ rowId, geometry: { type: 'Point', coordinates: [rowId, 50] } })),
      truncated: false,
    });
    const equipment = equipmentCollection([window('a', [0, 2]), window('b', [1])]);
    expect(equipment.features.map((f) => [f.properties.datasetId, f.properties.rowId])).toEqual([
      ['a', 0],
      ['a', 2],
      ['b', 1],
    ]);
    expect(equipment.features[2]?.geometry).toEqual({ type: 'Point', coordinates: [1, 50] });
  });

  it('fits the map round the measurements and their candidates, or to nothing when none is placed', () => {
    const rows = [
      row({ at: [-2.1, 57.1], candidates: [candidate({ to: [-2.3, 57.05] })] }),
      row({ rowId: 1, at: [-1.9, 57.2] }),
      row({ rowId: 2, at: null, status: 'not-placed' }),
    ];
    expect(attributionBounds(rows)).toEqual([-2.3, 57.05, -1.9, 57.2]);
    expect(attributionBounds([row({ at: null, status: 'not-placed' })])).toBeNull();
    expect(attributionBounds([])).toBeNull();
  });
});

describe('the circles and the sector round a picked measurement', () => {
  it('scales a degree by the radii of curvature of the WGS 84 ellipsoid', () => {
    const equator = metresPerDegree(0);
    expect(equator?.east).toBeCloseTo((6_378_137 * Math.PI) / 180, 6);
    expect(equator?.north).toBeCloseTo(110_574.2758, 3);
    const north = metresPerDegree(57);
    expect(north?.east).toBeCloseTo(60_772.1853, 3);
    expect(north?.north).toBeCloseTo(111_359.8754, 3);
    expect(metresPerDegree(90)).toBeNull();
    expect(metresPerDegree(-90)).toBeNull();
  });

  it('draws a closed circle whose every corner is the radius away', () => {
    const at: [number, number] = [-2.1, 57.1];
    const ring = circleRing(at, 200, 36);
    expect(ring).toHaveLength(37);
    expect(ring?.[36]).toEqual(ring?.[0]);
    for (const p of ring ?? []) expect(Math.hypot(...metres(at, p))).toBeCloseTo(200, 6);
    // The first corner is due north, the tenth due east.
    expect(metres(at, ring?.[0] ?? at)[0]).toBeCloseTo(0, 9);
    expect(metres(at, ring?.[9] ?? at)[0]).toBeCloseTo(200, 6);
    expect(circleRing([0, 90], 200)).toBeNull();
  });

  it('draws the sector upwind between the near distance and the radius, or from the point itself', () => {
    const at: [number, number] = [-2.1, 57.1];
    const ring = upwindRing(at, 90, 45, 50, 200, 4);
    // Five corners on the radius from 45° to 135°, five back along the near distance, and the first again.
    expect(ring).toHaveLength(11);
    expect(ring?.[10]).toEqual(ring?.[0]);
    const corner = (k: number) => metres(at, ring?.[k] ?? at);
    expect(Math.hypot(...corner(0))).toBeCloseTo(200, 6);
    expect(Math.hypot(...corner(5))).toBeCloseTo(50, 6);
    expect(corner(0)[0]).toBeCloseTo(corner(0)[1], 6);
    expect(corner(2)).toEqual([expect.closeTo(200, 6), expect.closeTo(0, 6)]);
    expect(corner(4)[0]).toBeCloseTo(-corner(4)[1], 6);
    const fromPoint = upwindRing(at, 0, 30, 0, 200, 2);
    expect(fromPoint).toHaveLength(5);
    expect(fromPoint?.[3]).toEqual(at);
  });

  it('draws the radius, the near distance and the sector upwind, as the row and the settings give them', () => {
    const parts = (r: AttributedRow | null, s: AttributionSettings) =>
      pickedCollection(r, s).features.map((f) => [f.properties.part, f.geometry.type]);
    expect(parts(row({ windFrom: 270 }), SETTINGS)).toEqual([
      ['radius', 'LineString'],
      ['near', 'LineString'],
      ['upwind', 'Polygon'],
    ]);
    expect(parts(row({ windFrom: null }), SETTINGS)).toEqual([
      ['radius', 'LineString'],
      ['near', 'LineString'],
    ]);
    expect(parts(row({ windFrom: 10 }), { ...SETTINGS, near: 0 })).toEqual([
      ['radius', 'LineString'],
      ['upwind', 'Polygon'],
    ]);
    expect(parts(row({ at: null, status: 'not-placed' }), SETTINGS)).toEqual([]);
    expect(parts(null, SETTINGS)).toEqual([]);
  });

  it('moves the map to the circle of the radius about a picked measurement', () => {
    const at: [number, number] = [-2.1, 57.1];
    const box = pickBox(row({ at }), SETTINGS);
    expect(box).not.toBeNull();
    const [w, s, e, n] = box ?? [0, 0, 0, 0];
    expect(metres(at, [e, n])).toEqual([expect.closeTo(200, 6), expect.closeTo(200, 6)]);
    expect(metres(at, [w, s])).toEqual([expect.closeTo(-200, 6), expect.closeTo(-200, 6)]);
    expect(pickBox(row({ at: null, status: 'not-placed' }), SETTINGS)).toBeNull();
    expect(pickBox(row({ at: [10, 90] }), SETTINGS)).toEqual([10, 90, 10, 90]);
  });
});

describe('the colours and marks', () => {
  it('takes the status colours, the text colours and the accent from the theme, or the light theme’s', () => {
    const tokens: Record<string, string> = {
      '--tw-ok': ' #4cc38a',
      '--tw-warn': '#e0a83a',
      '--tw-error': '#f2786d',
      '--tw-text': '#e4e8ee',
      '--tw-text-muted': '#9aa5b3',
      '--tw-accent': '#5fa3e0',
    };
    expect(attributionColours((n) => tokens[n] ?? '')).toEqual({
      attributed: '#4cc38a',
      ambiguous: '#e0a83a',
      unattributed: '#f2786d',
      counted: '#e4e8ee',
      ruledOut: '#9aa5b3',
      equipment: '#5fa3e0',
      upwind: '#5fa3e0',
    });
    expect(attributionColours(() => '')).toEqual(LIGHT_ATTRIBUTION);
  });

  it('reads a colour as written in the theme', () => {
    expect(rgbOf('#0f4c81')).toEqual([15, 76, 129]);
    expect(rgbOf(' #ABC ')).toEqual([170, 187, 204]);
    expect(rgbOf('rgb(1, 2, 300)')).toEqual([1, 2, 255]);
    expect(rgbOf('rgba(10,20,30,0.5)')).toEqual([10, 20, 30]);
    expect(rgbOf('teal')).toEqual([0, 0, 0]);
  });

  it('draws a square marker, its border in one colour and its inside in another', () => {
    const icon = squareIcon(4, 1, '#102030', '#ffffff');
    expect([icon.width, icon.height, icon.data.length]).toEqual([4, 4, 64]);
    const pixel = (x: number, y: number) => Array.from(icon.data.slice((y * 4 + x) * 4, (y * 4 + x) * 4 + 4));
    expect(pixel(0, 0)).toEqual([255, 255, 255, 255]);
    expect(pixel(3, 1)).toEqual([255, 255, 255, 255]);
    expect(pixel(1, 1)).toEqual([16, 32, 48, 255]);
    expect(pixel(2, 2)).toEqual([16, 32, 48, 255]);
    expect(pixel(1, 3)).toEqual([255, 255, 255, 255]);
  });
});
