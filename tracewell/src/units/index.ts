// Public entry point of the units module, imported elsewhere as '@tw/units': the cited unit
// registry, header and cell unit parsing, guarded conversions, physical bounds and default units,
// the time-zone registry with the reading of local times (decision D-43), and the quality codes of
// readings (decision D-49).

export type { RateParts } from './registry';
export {
  FIRST_UNIT_NAMES,
  REGISTRY_JSON,
  REGISTRY_VERSION,
  allUnits,
  findUnit,
  getUnit,
  rateParts,
  unitInfo,
} from './registry';
export type { ConvertCheck } from './convert';
export { applyConversion, checkConvertible, compatibleUnits, conversionMethod } from './convert';
export { parseHeaderUnit, splitValueUnit } from './header';
export { defaultTargetUnit, physicalBounds, quantityLabel, quantityText, sameFamily } from './quantities';
export type { QualityLevel } from './quality';
export { opcQualityLevel, opcQualityName, qualityLevel, qualityText, qualityWordLevel } from './quality';
export type { ClockChange, LocalReading, TimeZone, ZoneChange } from './zones';
export {
  ZONES_JSON,
  clockChangesBetween,
  dayStartInstant,
  findZone,
  fixedOffsetMinutes,
  fixedOffsetName,
  localDay,
  offsetAt,
  readLocal,
  utcOffsetName,
  zoneChange,
  zoneChanges,
  zoneRegistry,
  zoneRegistryRange,
} from './zones';
