/**
 * Reads a methane attribution's rows (FR-MET-03, SAD decision D-38): every dataset with a
 * locations role places the sites, assets and sources its rows name, by their geometries; then
 * every row of a measurements dataset that names no site is attributed by its point and the
 * direction the wind blew from, as @tw/methane works it out. Both are read from the working stage
 * (edits applied, excluded rows left out), datasets in the project's order and rows in row order.
 * Nothing is recorded. The native engine (attribution.rs) reads the same rows by the same rules,
 * and a reconciliation (reconcile.ts) attributes the measurements it reads by them too.
 *
 * - A locations row places what it names when it names a site and has a position: a source when
 *   it names one, else an asset when it names one, else its site.
 * - A measurement row that names a site is counted, not attributed; one that names no site, with
 *   no position, is not placed. Its point is its own for a point, else the centre of its box; a
 *   point without a finite longitude and latitude is no position.
 * - A wind direction that is not a number from 0 to 360 is read as none, and counted.
 */
import {
  PlaceIndex,
  attributeAt,
  boxOfParts,
  nameOf,
  partsOf,
  windDirection,
  type LonLat,
  type Place,
} from '@tw/methane';
import {
  EngineError,
  MAX_ATTRIBUTED_ROWS,
  MAX_ROW_CANDIDATES,
  textOf,
  tx,
  type AttributedRow,
  type Attribution,
  type AttributionDataset,
  type AttributionSettings,
  type CellValue,
  type ColumnId,
  type Msg,
  type Unplaced,
} from '@tw/model';
import { pointOf, walkPlaces } from '@tw/steps';
import type { View } from '@tw/table';
import { roleColumnsProblem } from './decisions';
import type { DatasetState, ProjectState } from './state';
import { workingView } from './views';

/** Rows of measurements read between calls of the progress callback, which may stop the work. */
export const ATTRIBUTE_BLOCK = 1024;

function blank(ds: DatasetState, kind: AttributionDataset['kind'], rows: number): AttributionDataset {
  return {
    datasetId: ds.id,
    name: ds.dataset.schema.name,
    kind,
    rows,
    places: 0,
    noName: 0,
    noPosition: 0,
    named: 0,
    attributed: 0,
    ambiguous: 0,
    unattributed: 0,
    invalidWind: 0,
    problem: null,
  };
}

/** A role whose columns no longer fit its dataset: the error's words, with its template. */
function unusable(entry: AttributionDataset, e: EngineError): void {
  const m: Msg =
    e.messageText === undefined
      ? { text: e.message, template: '{0}', values: [e.message] }
      : { text: e.message, template: e.messageText.template, values: e.messageText.values };
  entry.problem = m.text;
  entry.problemText = textOf(m);
}

/** Why a dataset's rows have no position, as the map says it. */
function unplaced(entry: AttributionDataset, u: Unplaced): void {
  entry.problem = u.reason;
  if (u.reasonText !== undefined) entry.problemText = u.reasonText;
}

function cell(view: View, column: ColumnId | null, r: number): CellValue {
  return column === null ? null : view.value(r, column);
}

/** The places the project's locations datasets give, and what each of those datasets gave. */
export interface PlacesRead {
  places: Place[];
  /** How many distinct sites, assets and sources they place. */
  identities: number;
  /** Each locations dataset's entry, by its position among the project's datasets. */
  entries: Map<number, AttributionDataset>;
}

/**
 * Reads the places of every dataset with a locations role, in the project's order, rows in row
 * order: the order that decides between equally near rows.
 */
export function readPlaces(state: ProjectState): PlacesRead {
  const entries = new Map<number, AttributionDataset>();
  const places: Place[] = [];
  const identities = new Map<string, number>();
  let index = -1;
  for (const ds of state.datasets.values()) {
    index++;
    const role = ds.methaneRole;
    if (role === null || role.kind !== 'locations') continue;
    const view = workingView(ds);
    const entry = blank(ds, 'locations', view.rowCount);
    entries.set(index, entry);
    const problem = roleColumnsProblem(ds, role);
    if (problem !== null) {
      unusable(entry, problem);
      continue;
    }
    const placing = walkPlaces(view, (r, g) => {
      const site = nameOf(cell(view, role.site, r));
      if (site === null) return;
      const parts = partsOf(g);
      const box = boxOfParts(parts);
      if (box === null) return;
      const asset = nameOf(cell(view, role.asset, r));
      const source = nameOf(cell(view, role.source, r));
      const key = JSON.stringify([site, asset, source]);
      let identity = identities.get(key);
      if (identity === undefined) {
        identity = identities.size;
        identities.set(key, identity);
      }
      places.push({ site, asset, source, identity, datasetId: ds.id, rowId: r, parts, box });
      entry.places++;
    });
    for (const r of view.rows()) if (nameOf(cell(view, role.site, r)) === null) entry.noName++;
    entry.noPosition = entry.rows - entry.noName - entry.places;
    if (placing.unplaced !== null) unplaced(entry, placing.unplaced);
  }
  return { places, identities: identities.size, entries };
}

/** The points of a view's placed rows, given row by row as the rows are read in order. */
export class RowPoints {
  private readonly ids: number[] = [];
  private readonly points: LonLat[] = [];
  private k = 0;
  /** Why none of the view's rows is placed, if so. */
  readonly unplaced: Unplaced | null;

  constructor(view: View) {
    const placing = walkPlaces(view, (r, g) => {
      const p = pointOf(g);
      if (p === null || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) return;
      this.ids.push(r);
      this.points.push([p[0], p[1]]);
    });
    this.unplaced = placing.unplaced;
  }

  /**
   * The point of row `r`: its own for a point, else the centre of its box; null when it has none.
   * Rows are asked for in row order, each once at most.
   */
  at(r: number): LonLat | null {
    while (this.k < this.ids.length && (this.ids[this.k] as number) < r) this.k++;
    if (this.k < this.ids.length && this.ids[this.k] === r) return this.points[this.k++] as LonLat;
    return null;
  }
}

/** What measurements that name no site are attributed by: the settings and the places, indexed. */
export interface Attributor {
  settings: AttributionSettings;
  index: PlaceIndex;
  /** How many distinct sites, assets and sources the places are. */
  places: number;
}

/** The project's places, indexed for its attribution settings. */
export function attributorOf(state: ProjectState, settings: AttributionSettings): Attributor {
  const read = readPlaces(state);
  return { settings, index: new PlaceIndex(read.places, settings.radius), places: read.identities };
}

/**
 * The project's measurements that name no site, attributed as its settings say. `progress` is
 * called before each block of rows, with how many are done and how many there are; it may throw
 * to stop the work (a cancelled job).
 */
export async function attribute(
  state: ProjectState,
  progress: (done: number, total: number) => Promise<void>,
): Promise<Attribution> {
  const settings = state.attribution;
  if (settings === null) throw noAttributionSettingsError();
  const { places, identities, entries } = readPlaces(state);
  const measurements: { ds: DatasetState; view: View; entry: AttributionDataset }[] = [];
  let index = -1;
  for (const ds of state.datasets.values()) {
    index++;
    const role = ds.methaneRole;
    if (role === null || role.kind !== 'measurements') continue;
    const view = workingView(ds);
    const entry = blank(ds, 'measurements', view.rowCount);
    entries.set(index, entry);
    const problem = roleColumnsProblem(ds, role);
    if (problem !== null) {
      unusable(entry, problem);
      continue;
    }
    measurements.push({ ds, view, entry });
  }

  const placeIndex = new PlaceIndex(places, settings.radius);
  const counts = { rows: 0, attributed: 0, ambiguous: 0, unattributed: 0, notPlaced: 0 };
  const rows: AttributedRow[] = [];
  const total = measurements.reduce((n, m) => n + m.view.rowCount, 0);
  let done = 0;
  for (const { ds, view, entry } of measurements) {
    const role = ds.methaneRole;
    if (role === null) continue;
    const points = new RowPoints(view);
    if (points.unplaced !== null) unplaced(entry, points.unplaced);
    for (const r of view.rows()) {
      if (done % ATTRIBUTE_BLOCK === 0) await progress(done, total);
      done++;
      const at = points.at(r);
      if (nameOf(cell(view, role.site, r)) !== null) {
        entry.named++;
        continue;
      }
      counts.rows++;
      const wind = cell(view, role.wind, r);
      const windFrom = windDirection(wind);
      if (wind !== null && windFrom === null) entry.invalidWind++;
      const listed = rows.length < MAX_ATTRIBUTED_ROWS;
      if (at === null) {
        entry.noPosition++;
        counts.notPlaced++;
        if (listed) {
          rows.push({
            datasetId: ds.id,
            rowId: r,
            status: 'not-placed',
            site: null,
            asset: null,
            source: null,
            windFrom,
            at: null,
            candidates: [],
            candidateCount: 0,
            countedCount: 0,
          });
        }
        continue;
      }
      const a = attributeAt(at, windFrom, settings, placeIndex);
      entry[a.status]++;
      counts[a.status]++;
      if (!listed) continue;
      rows.push({
        datasetId: ds.id,
        rowId: r,
        status: a.status,
        site: a.site,
        asset: a.asset,
        source: a.source,
        windFrom,
        at: [at[0], at[1]],
        candidates: a.candidates.slice(0, MAX_ROW_CANDIDATES).map((c) => ({
          site: c.place.site,
          asset: c.place.asset,
          source: c.place.source,
          datasetId: c.place.datasetId,
          rowId: c.place.rowId,
          distance: c.distance,
          bearing: c.bearing,
          offWind: c.offWind,
          wind: c.wind,
          counted: c.counted,
          to: [c.to[0], c.to[1]],
        })),
        candidateCount: a.candidates.length,
        countedCount: a.counted,
      });
    }
  }
  await progress(done, total);
  return {
    settings: { ...settings },
    places: identities,
    datasets: [...entries.entries()].sort((a, b) => a[0] - b[0]).map(([, e]) => e),
    counts,
    rows,
    truncated: counts.rows > rows.length,
  };
}

export function noAttributionSettingsError(): EngineError {
  return new EngineError(
    'INVALID_INPUT',
    tx`The project has no attribution settings.`,
    tx`Set the radius, the near distance and the wind tolerance in Methane › Attribution settings, then attribute.`,
  );
}
