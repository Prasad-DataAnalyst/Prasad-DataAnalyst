// Public entry point of the geo module, imported elsewhere as '@tw/geo': GeoJSON geometry
// validation, bounding boxes, longitude/latitude range checks and the swap heuristic, point
// construction, coordinate transformation between the systems of the CRS registry, and the ESRI
// WKT of each of those systems.

export type { GeometryProblem, GeometryProblemCode } from './types';
export { geometryProblems, isGeometry } from './validate';
export { bboxContains, bboxIntersectsGeometry, geometryBbox } from './bbox';
export { geometryInRange, inLonLatRange, likelySwapped } from './range';
export { pointFromLatLon, positionsOf } from './positions';
export {
  CRS_REGISTRY_SOURCE,
  CRS_REGISTRY_VERSION,
  crsDefinition,
  crsTransformer,
  supportedCrs,
  type CrsDefinition,
  type CrsOperation,
  type CrsTransformer,
} from './crs/transform';
export { esriWkt, ogcWkt } from './crs/wkt';
// The operation methods one by one, as the register of calculation methods' cases check them (FR-PRC-05).
export {
  ellipsoid,
  fromGeocentric,
  helmert,
  lambertConic2,
  lccForward,
  lccReverse,
  tmForward,
  tmReverse,
  toGeocentric,
  transverseMercator,
  type Ellipsoid,
  type Helmert,
} from './crs/methods';
export { MERCATOR_MAX_LATITUDE, mercatorCell } from './crs/tiles';
// The logarithm and exponential both engines compute to the same bits, for the methane draws.
export { exp as exactExp, log as exactLog, log1p as exactLog1p } from './crs/exact';
// The sine, cosine and arctangent both engines compute to the same bits, for methane attribution.
export { PI as EXACT_PI, atan2 as exactAtan2, cos as exactCos, sin as exactSin } from './crs/exact';
