/** Export profiles are named by destination, not format (SAD section 10.1). */
import { EngineError, type ColumnSchema, type ExportProfile, type ExportProfileId, tx } from '@tw/model';
import profilesText from './profiles.json?raw';

const PROFILE_IDS: readonly ExportProfileId[] = [
  'excel',
  'production-report',
  'emissions-statement',
  'csv',
  'bi',
  'parquet',
  'geojson',
  'shapefile',
  'kml',
  'flatgeobuf',
  'geopackage',
  'pdf',
];
const EXTENSIONS: readonly ExportProfile['dataExtension'][] = [
  '.xlsx',
  '.csv',
  '.parquet',
  '.geojson',
  '.shp',
  '.kml',
  '.fgb',
  '.gpkg',
  '.pdf',
];

function broken(message: string): EngineError {
  return new EngineError(
    'INTERNAL',
    tx`The export profile list is invalid: ${message}`,
    tx`The profile list shipped with Tracewell is damaged; reinstall Tracewell or restore the file.`,
  );
}

/** The profiles, in the order the export centre shows them. The native engine reads the same file. */
export const EXPORT_PROFILES: readonly ExportProfile[] = loadProfiles(profilesText);

/** Parses the profile list, checking each profile has a known ID and every field the UI shows. */
export function loadProfiles(text: string): readonly ExportProfile[] {
  const list = (JSON.parse(text) as { profiles?: unknown }).profiles;
  if (!Array.isArray(list)) throw broken('it has no list of profiles.');
  return Object.freeze(
    list.map((p: Record<string, unknown>) => {
      const ok =
        typeof p['id'] === 'string' &&
        (PROFILE_IDS as readonly string[]).includes(p['id']) &&
        typeof p['label'] === 'string' &&
        Array.isArray(p['destinations']) &&
        p['destinations'].every((d) => typeof d === 'string') &&
        typeof p['dataExtension'] === 'string' &&
        (EXTENSIONS as readonly string[]).includes(p['dataExtension']) &&
        typeof p['description'] === 'string';
      if (!ok) throw broken(`the profile ${JSON.stringify(p['id'])} is incomplete or unknown.`);
      return Object.freeze({ ...(p as unknown as ExportProfile) });
    }),
  );
}

/** A name with its unit as a header has them: 'Pressure [kPa]', or just the name without one. */
export function withUnit(name: string, unit: string | null): string {
  return unit === null ? name : `${name} [${unit}]`;
}

/** 'Pressure [kPa]', or just the name when the column has no unit. */
export function headerFor(col: Pick<ColumnSchema, 'name' | 'unit'>): string {
  return withUnit(col.name, col.unit.value);
}

/** The inverse of headerFor: only a trailing ' [unit]' is read as the unit. */
export function parseHeader(h: string): { name: string; unit: string | null } {
  const m = /^(.*) \[([^[\]]+)\]$/s.exec(h);
  return m === null ? { name: h, unit: null } : { name: m[1] as string, unit: m[2] as string };
}
