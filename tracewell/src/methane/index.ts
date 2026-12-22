// Public entry point of the methane module (R1, SAD decision D-34), imported as '@tw/methane'.
export type { Candidate, LonLat, Nearest, Part, Place, Plane, RowAttribution } from './attribution';
export {
  PlaceIndex,
  angleBetween,
  attributeAt,
  bearingOf,
  boxOfParts,
  nearestOf,
  partsOf,
  planeAt,
  windDirection,
} from './attribution';
export { LIBRARY_BASIS, TECHNOLOGY_LIBRARY, defaultTechnologies } from './library';
export type { RoleRows, RowNames } from './hierarchy';
export { foldedName, methaneHierarchy, nameOf } from './hierarchy';
export type { Spread } from './montecarlo';
export { Draws, MAX_CHOICES, percentile, range95, spreadOf } from './montecarlo';
export type { Adjustment, InventoryRate, MeasuredRate, SiteRows, VisitRows } from './reconcile';
export { NON_DETECT_SHARE, Reconciler } from './reconcile';
export type { ReadingUse, RunState, SiteRunTime } from './signals';
export { RunReadings, runStateOf } from './signals';
