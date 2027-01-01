/**
 * Export planning (SAD section 10.1): which data files a profile produces, the format-limit
 * substitutions it needs (TW-EXP-002), and refusals with a fix (TW-EXP-003). Nothing is dropped
 * silently: every substitution is listed in the README, the manifest and the Report sheet.
 */
import {
  EXCEL_MAX_CELL_CHARS,
  EXCEL_MAX_DATA_ROWS,
  textOf as templateOf,
  tx,
  type ColumnId,
  type CrsRef,
  type Detection,
  type ExportProfileId,
  type ExportProfileStatus,
  type LogicalType,
  type Msg,
  type Step,
  type Substitution,
} from '@tw/model';
import { esriWkt } from '@tw/geo';
import type { View } from '@tw/table';
import { biColumns, biHeaderProblem } from './bi';
import { analyseFgb, fgbAttributes, fgbCrs } from './flatgeobuf';
import { analyseGpkg, gpkgAttributes, gpkgNameProblem, gpkgOwnColumns, gpkgSrs } from './geopackage';
import { analyseKml, kmlAttributes } from './kml';
import { EXPORT_PROFILES, headerFor } from './profiles';
import {
  SHAPEFILE_MAX_BYTES,
  analyseShapes,
  dbfFields,
  shapeSource,
  shapefileSizes,
  unfitColumns,
  type ShapeSource,
} from './shapefile';
import { geometrySource } from './source';
import { textOf } from './values';

export { geometrySource } from './source';

export type DataKind =
  | 'csv'
  | 'bi'
  | 'xlsx'
  | 'report'
  | 'statements'
  | 'parquet'
  | 'geojson'
  | 'shapefile'
  | 'kml'
  | 'flatgeobuf'
  | 'geopackage'
  | 'pdf';

/** Format limits; only tests lower them, to reach a substitution without gigabytes of data. */
export interface ExportLimits {
  shapefileMaxBytes: number;
}

export const DEFAULT_LIMITS: ExportLimits = Object.freeze({ shapefileMaxBytes: SHAPEFILE_MAX_BYTES });

export interface ExportPlan {
  profile: ExportProfileId;
  available: boolean;
  /** Why the profile is refused, and how to fix it, written for translation. */
  reason?: Msg;
  fix?: Msg;
  substitutions: Substitution[];
  dataFiles: { path: string; kind: DataKind; columns: ColumnId[] }[];
}

const WGS84 = new Set(['OGC:CRS84', 'EPSG:4326']);

function longTextColumns(view: View): ColumnId[] {
  const out: ColumnId[] = [];
  for (const c of view.schema.columns) {
    if (c.type.value !== 'string' && c.type.value !== 'geometry') continue;
    for (const r of view.rows()) {
      if (textOf(view.value(r, c.id)).length > EXCEL_MAX_CELL_CHARS) {
        out.push(c.id);
        break;
      }
    }
  }
  return out;
}

function excelPlan(view: View): ExportPlan {
  const all = view.columnIds();
  if (view.rowCount > EXCEL_MAX_DATA_ROWS) {
    return {
      profile: 'excel',
      available: true,
      substitutions: [
        {
          ruleId: 'TW-EXP-002',
          what: `${view.rowCount} data rows`,
          why: `An Excel sheet holds at most ${EXCEL_MAX_DATA_ROWS} data rows below its header.`,
          instead:
            'The data is delivered as data.csv in the package; the workbook keeps the Report and Log sheets and a notice.',
        },
      ],
      dataFiles: [
        { path: 'data.csv', kind: 'csv', columns: all },
        { path: 'data.xlsx', kind: 'xlsx', columns: [] },
      ],
    };
  }
  const long = longTextColumns(view);
  if (long.length > 0) {
    const names = long.map((id) => view.columnSchema(id).name);
    return {
      profile: 'excel',
      available: true,
      substitutions: [
        {
          ruleId: 'TW-EXP-002',
          what: `the column${long.length > 1 ? 's' : ''} ${names.join(', ')}`,
          why: `Some values are longer than the ${EXCEL_MAX_CELL_CHARS} characters an Excel cell can hold.`,
          instead: 'These columns are delivered in data-long-text.csv in the package, row for row with the Data sheet.',
        },
      ],
      dataFiles: [
        { path: 'data.xlsx', kind: 'xlsx', columns: all.filter((c) => !long.includes(c)) },
        { path: 'data-long-text.csv', kind: 'csv', columns: long },
      ],
    };
  }
  return {
    profile: 'excel',
    available: true,
    substitutions: [],
    dataFiles: [{ path: 'data.xlsx', kind: 'xlsx', columns: all }],
  };
}

/** A daily or monthly report needs a date for each row and a number to report; its settings say the rest (D-52). */
function reportPlan(view: View, file: string): ExportPlan {
  const base = { profile: 'production-report' as const, substitutions: [], dataFiles: [] };
  const has = (...types: LogicalType[]) => view.schema.columns.some((c) => types.includes(c.type.value));
  if (!has('date', 'datetime')) {
    return {
      ...base,
      available: false,
      reason: tx`A daily or monthly report needs a date column, which says the day each row is of.`,
      fix: tx`Set the type of the column that holds the days to date.`,
    };
  }
  if (!has('number', 'integer')) {
    return {
      ...base,
      available: false,
      reason: tx`A daily or monthly report needs a number column to report.`,
      fix: tx`Set the type of the columns that hold the values to number.`,
    };
  }
  return { ...base, available: true, dataFiles: [{ path: file, kind: 'report', columns: [] }] };
}

/** Emissions statements need the step that works out what was emitted for each row, and rows that are still cargoes (D-57). */
function statementPlan(steps: readonly Step[], file: string): ExportPlan {
  const base = { profile: 'emissions-statement' as const, substitutions: [], dataFiles: [] };
  if (!steps.some((s) => s.kind === 'cargo_emissions')) {
    return {
      ...base,
      available: false,
      reason: tx`An emissions statement needs a step that adds up what was emitted for each cargo.`,
      fix: tx`Add the step with Data › Emissions of LNG cargoes.`,
    };
  }
  const resample = steps.find((s) => s.kind === 'resample');
  if (resample !== undefined) {
    return {
      ...base,
      available: false,
      reason: tx`The output is resampled, so its rows are no longer cargoes.`,
      fix: tx`Remove step ${resample.id} to state the emissions of the cargoes.`,
    };
  }
  return { ...base, available: true, dataFiles: [{ path: file, kind: 'statements', columns: [] }] };
}

function geojsonPlan(view: View, crs: Detection<CrsRef> | null): ExportPlan {
  const base = { profile: 'geojson' as const, substitutions: [], dataFiles: [] };
  const source = geometrySource(view);
  if (source === null) {
    return {
      ...base,
      available: false,
      reason: tx`The dataset has no geometry column and no latitude and longitude columns.`,
      fix: tx`Set the latitude and longitude roles on the coordinate columns, or export as CSV or Excel.`,
    };
  }
  if (crs === null || !WGS84.has(crs.value.code)) {
    return {
      ...base,
      available: false,
      reason:
        crs === null
          ? tx`GeoJSON requires WGS84 coordinates (TW-EXP-003); this dataset is in an undeclared coordinate system.`
          : tx`GeoJSON requires WGS84 coordinates (TW-EXP-003); this dataset is in ${crs.value.code}.`,
      fix: tx`Transform the coordinates to EPSG:4326 first (Data › Transform coordinates), or export as CSV or Excel.`,
    };
  }
  return {
    ...base,
    available: true,
    dataFiles: [{ path: 'data.geojson', kind: 'geojson', columns: view.columnIds() }],
  };
}

/** The CRS code of the data, or null when it is not known. */
export function knownCrs(crs: Detection<CrsRef> | null): string | null {
  const code = crs?.value.code;
  return code === undefined || code === 'unknown' ? null : code;
}

function shapefilePlan(view: View, crs: Detection<CrsRef> | null, limits: ExportLimits): ExportPlan {
  const base = { profile: 'shapefile' as const, substitutions: [], dataFiles: [] };
  const refused = (reason: Msg, fix: Msg): ExportPlan => ({ ...base, available: false, reason, fix });
  const code = knownCrs(crs);
  const source = shapeSource(view, code);
  if (source === null) {
    return refused(
      tx`The dataset has no geometry column and no coordinate columns (longitude and latitude, or easting and northing).`,
      tx`Set the coordinate roles on the coordinate columns, or export as CSV or Excel.`,
    );
  }
  if (code === null) {
    return refused(
      tx`The coordinate reference system of the data is not known, and a Shapefile records it in its .prj file.`,
      tx`Set the coordinate reference system of the dataset first.`,
    );
  }
  if (esriWkt(code) === null) {
    return refused(
      tx`A Shapefile records its coordinate reference system in its .prj file, and ${code} is not one this edition can describe.`,
      tx`Transform the coordinates to a listed coordinate reference system first (Data › Transform coordinates).`,
    );
  }
  const shapes = analyseShapes(view, source);
  if (shapes.problem !== null) {
    return refused(
      shapes.problem,
      tx`Filter the rows to one kind of geometry, or export as FlatGeobuf or GeoJSON, which hold any mix.`,
    );
  }
  const attributes = view
    .columnIds()
    .filter((id) => !('geometry' in source && id === source.geometry))
    .map((id) => view.columnSchema(id));
  const unfit = unfitColumns(view, attributes);
  const fields = dbfFields(
    view,
    attributes.filter((c) => !unfit.includes(c.id)),
  );
  const sizes = shapefileSizes(view, source, shapes, fields);
  const largest = Math.max(sizes.dbf, sizes.shp);
  if (largest > limits.shapefileMaxBytes) {
    // FR-EXP-03: the data goes to FlatGeobuf, which keeps the CRS, every column and any size.
    const fgb = flatgeobufPlan(view, crs);
    if (!fgb.available) return { ...fgb, profile: 'shapefile' };
    return {
      ...fgb,
      profile: 'shapefile',
      substitutions: [
        {
          ruleId: 'TW-EXP-002',
          what: 'the Shapefile',
          why: `It would hold a file of ${largest} bytes, more than the 2 GB its format can address.`,
          instead:
            'The data is delivered as data.fgb, a FlatGeobuf file in the same coordinate reference system with every column under its full name, which QGIS, ArcGIS Pro and GDAL open.',
        },
        ...fgb.substitutions,
      ],
    };
  }
  const substitutions: Substitution[] = [];
  if (unfit.length > 0) {
    const names = unfit.map((id) => view.columnSchema(id).name);
    substitutions.push({
      ruleId: 'TW-EXP-002',
      what: `the column${unfit.length > 1 ? 's' : ''} ${names.join(', ')}`,
      why: 'Some values do not fit a .dbf field exactly: text longer than 254 bytes or starting or ending with spaces, which readers remove, or numbers too long for the field.',
      instead: 'These columns are delivered in data-long-text.csv in the package, row for row with the Shapefile.',
    });
  }
  if (shapes.bad > 0) {
    substitutions.push({
      ruleId: 'TW-EXP-002',
      what: `${shapes.bad} geometr${shapes.bad > 1 ? 'ies' : 'y'}`,
      why: 'They do not have the shape of a geometry: a misplaced array or an unknown type.',
      instead: 'Their rows have no shape in the Shapefile; their other values are kept.',
    });
  }
  return {
    ...base,
    available: true,
    substitutions,
    dataFiles: [
      { path: 'data.shp', kind: 'shapefile', columns: fields.map((f) => f.column.id) },
      ...(unfit.length > 0 ? [{ path: 'data-long-text.csv', kind: 'csv' as const, columns: unfit }] : []),
    ],
  };
}

function flatgeobufPlan(view: View, crs: Detection<CrsRef> | null): ExportPlan {
  const base = { profile: 'flatgeobuf' as const, substitutions: [], dataFiles: [] };
  const refused = (reason: Msg, fix: Msg): ExportPlan => ({ ...base, available: false, reason, fix });
  const code = knownCrs(crs);
  const source: ShapeSource | null = shapeSource(view, code);
  if (source === null) {
    return refused(
      tx`The dataset has no geometry column and no coordinate columns (longitude and latitude, or easting and northing).`,
      tx`Set the coordinate roles on the coordinate columns, or export as CSV or Excel.`,
    );
  }
  if (code === null) {
    return refused(
      tx`The coordinate reference system of the data is not known, and a FlatGeobuf file records it.`,
      tx`Set the coordinate reference system of the dataset first.`,
    );
  }
  if (fgbCrs(code) === null) {
    return refused(
      tx`A FlatGeobuf file records its coordinate reference system by EPSG code, and ${code} has none.`,
      tx`Transform the coordinates to a listed coordinate reference system first (Data › Transform coordinates).`,
    );
  }
  const a = analyseFgb(view, source);
  if (a.mixed) {
    return refused(
      tx`A FlatGeobuf file holds geometries all with heights or all without, and this dataset has both.`,
      tx`Filter the rows to geometries all with or all without heights, or export as GeoJSON, which holds any mix.`,
    );
  }
  const geometries = (n: number) => `${n} geometr${n > 1 ? 'ies' : 'y'}`;
  const substitutions: Substitution[] = [];
  if (a.bad > 0) {
    substitutions.push({
      ruleId: 'TW-EXP-002',
      what: geometries(a.bad),
      why: 'They do not have the shape of a geometry: a misplaced array or an unknown type.',
      instead: 'Their features have no geometry; their other values are kept.',
    });
  }
  if (a.long > 0) {
    substitutions.push({
      ruleId: 'TW-EXP-002',
      what: geometries(a.long),
      why: 'Their positions hold more than three numbers, and a FlatGeobuf position holds x, y and a height.',
      instead: 'Each position keeps its first three numbers; the GeoJSON export keeps them all.',
    });
  }
  return {
    ...base,
    available: true,
    substitutions,
    dataFiles: [{ path: 'data.fgb', kind: 'flatgeobuf', columns: fgbAttributes(view, source).map((c) => c.id) }],
  };
}

function geopackagePlan(view: View, crs: Detection<CrsRef> | null): ExportPlan {
  const base = { profile: 'geopackage' as const, substitutions: [], dataFiles: [] };
  const refused = (reason: Msg, fix: Msg): ExportPlan => ({ ...base, available: false, reason, fix });
  const code = knownCrs(crs);
  const source: ShapeSource | null = shapeSource(view, code);
  if (source === null) {
    return refused(
      tx`The dataset has no geometry column and no coordinate columns (longitude and latitude, or easting and northing).`,
      tx`Set the coordinate roles on the coordinate columns, or export as CSV or Excel.`,
    );
  }
  if (code === null) {
    return refused(
      tx`The coordinate reference system of the data is not known, and a GeoPackage records it.`,
      tx`Set the coordinate reference system of the dataset first.`,
    );
  }
  if (gpkgSrs(code) === null) {
    return refused(
      tx`A GeoPackage describes its coordinate reference system in Well-Known Text, and Tracewell has no description of ${code}.`,
      tx`Export as FlatGeobuf, which records the EPSG code alone, or transform the coordinates to a listed coordinate reference system first (Data › Transform coordinates).`,
    );
  }
  const attributes = gpkgAttributes(view, source);
  const headers = attributes.map((c) => headerFor(c));
  const problem = gpkgNameProblem(headers);
  if (problem !== null) return refused(problem, tx`Rename one of the columns first.`);
  const a = analyseGpkg(view, source);
  const geometries = (n: number) => `${n} geometr${n > 1 ? 'ies' : 'y'}`;
  const substitutions: Substitution[] = [];
  if (a.bad > 0) {
    substitutions.push({
      ruleId: 'TW-EXP-002',
      what: geometries(a.bad),
      why: 'They do not have the shape of a geometry: a misplaced array or an unknown type.',
      instead: 'Their features have no geometry; their other values are kept.',
    });
  }
  if (a.long > 0) {
    substitutions.push({
      ruleId: 'TW-EXP-002',
      what: geometries(a.long),
      why: 'Their positions hold more than three numbers, and a GeoPackage position holds x, y and a height.',
      instead: 'Each position keeps its first three numbers; the GeoJSON export keeps them all.',
    });
  }
  if (a.uneven > 0) {
    substitutions.push({
      ruleId: 'TW-EXP-002',
      what: geometries(a.uneven),
      why: 'Some of their positions have heights and others do not, and a GeoPackage geometry has a height at every position or at none.',
      instead: 'They are written without heights; the GeoJSON export keeps them.',
    });
  }
  const own = gpkgOwnColumns(headers);
  if (own.fid !== 'fid' || own.geom !== 'geom') {
    substitutions.push({
      ruleId: 'TW-EXP-002',
      what: 'the feature ID and geometry fields',
      why: 'A column of the data already has the name "fid" or "geom".',
      instead: `The feature IDs are in the field "${own.fid}" and the geometries in "${own.geom}".`,
    });
  }
  return {
    ...base,
    available: true,
    substitutions,
    dataFiles: [{ path: 'data.gpkg', kind: 'geopackage', columns: attributes.map((c) => c.id) }],
  };
}

function kmlPlan(view: View, crs: Detection<CrsRef> | null): ExportPlan {
  const base = { profile: 'kml' as const, substitutions: [], dataFiles: [] };
  const source = geometrySource(view);
  if (source === null) {
    return {
      ...base,
      available: false,
      reason: tx`The dataset has no geometry column and no latitude and longitude columns.`,
      fix: tx`Set the latitude and longitude roles on the coordinate columns, or export as CSV or Excel.`,
    };
  }
  if (crs === null || !WGS84.has(crs.value.code)) {
    return {
      ...base,
      available: false,
      reason:
        crs === null
          ? tx`KML holds WGS 84 longitude and latitude; this dataset is in an undeclared coordinate system.`
          : tx`KML holds WGS 84 longitude and latitude; this dataset is in ${crs.value.code}.`,
      fix: tx`Transform the coordinates to EPSG:4326 first (Data › Transform coordinates), or export as a Shapefile, which keeps the coordinate reference system of the data.`,
    };
  }
  const attributes = kmlAttributes(view, source);
  const a = analyseKml(view, source, attributes);
  const geometries = (n: number) => `${n} geometr${n > 1 ? 'ies' : 'y'}`;
  const substitutions: Substitution[] = [];
  if (a.unfit.length > 0) {
    const names = a.unfit.map((id) => view.columnSchema(id).name);
    substitutions.push({
      ruleId: 'TW-EXP-002',
      what: `the column${a.unfit.length > 1 ? 's' : ''} ${names.join(', ')}`,
      why: 'Some values hold characters XML cannot carry, such as control characters.',
      instead: 'These columns are delivered in data-long-text.csv in the package, row for row with the placemarks.',
    });
  }
  if (a.bad > 0) {
    substitutions.push({
      ruleId: 'TW-EXP-002',
      what: geometries(a.bad),
      why: 'They do not have the shape of a geometry: a misplaced array or an unknown type.',
      instead: 'Their placemarks have no geometry; their other values are kept.',
    });
  }
  if (a.long > 0) {
    substitutions.push({
      ruleId: 'TW-EXP-002',
      what: geometries(a.long),
      why: 'Their positions hold more than three numbers, and a KML position holds longitude, latitude and height.',
      instead: 'Each position keeps its first three numbers; the GeoJSON export keeps them all.',
    });
  }
  return {
    ...base,
    available: true,
    substitutions,
    dataFiles: [
      {
        path: 'data.kml',
        kind: 'kml',
        columns: attributes.filter((c) => !a.unfit.includes(c.id)).map((c) => c.id),
      },
      ...(a.unfit.length > 0 ? [{ path: 'data-long-text.csv', kind: 'csv' as const, columns: a.unfit }] : []),
    ],
  };
}

/** What a plan may need besides the view. */
export interface PlanOptions {
  limits?: ExportLimits;
  /** The dataset's steps, one of which an emissions statement follows. */
  steps?: readonly Step[];
  /** The name of a report's workbook or of the first statement, once it is known what they are of. */
  file?: string;
}

/** What a profile makes of a view. */
export function planExport(
  view: View,
  profile: ExportProfileId,
  crs: Detection<CrsRef> | null,
  { limits = DEFAULT_LIMITS, steps = [], file }: PlanOptions = {},
): ExportPlan {
  switch (profile) {
    case 'excel':
      return excelPlan(view);
    case 'production-report':
      return reportPlan(view, file ?? 'report.xlsx');
    case 'emissions-statement':
      return statementPlan(steps, file ?? 'statement.pdf');
    case 'csv':
      return {
        profile,
        available: true,
        substitutions: [],
        dataFiles: [{ path: 'data.csv', kind: 'csv', columns: view.columnIds() }],
      };
    case 'bi': {
      // No format limit applies; only two headers Power BI would take for one column refuse it.
      const problem = biHeaderProblem(biColumns(view.schema.columns));
      return problem === null
        ? {
            profile,
            available: true,
            substitutions: [],
            dataFiles: [{ path: 'data.csv', kind: 'bi', columns: view.columnIds() }],
          }
        : { profile, available: false, ...problem, substitutions: [], dataFiles: [] };
    }
    case 'parquet':
      return {
        profile,
        available: true,
        substitutions: [],
        dataFiles: [{ path: 'data.parquet', kind: 'parquet', columns: view.columnIds() }],
      };
    case 'geojson':
      return geojsonPlan(view, crs);
    case 'shapefile':
      return shapefilePlan(view, crs, limits);
    case 'kml':
      return kmlPlan(view, crs);
    case 'flatgeobuf':
      return flatgeobufPlan(view, crs);
    case 'geopackage':
      return geopackagePlan(view, crs);
    case 'pdf':
      // The report describes the data and holds none of it, so no format limit applies.
      return {
        profile,
        available: true,
        substitutions: [],
        dataFiles: [{ path: 'report.pdf', kind: 'pdf', columns: [] }],
      };
  }
}

/** What each profile makes of a view that the dataset's `steps` made. */
export function profileStatuses(
  view: View,
  crs: Detection<CrsRef> | null,
  steps: readonly Step[] = [],
): ExportProfileStatus[] {
  return EXPORT_PROFILES.map((profile) => {
    const plan = planExport(view, profile.id, crs, { steps });
    return {
      profile,
      available: plan.available,
      ...(plan.reason === undefined ? {} : { reason: plan.reason.text, reasonText: templateOf(plan.reason) }),
      ...(plan.fix === undefined ? {} : { fix: plan.fix.text, fixText: templateOf(plan.fix) }),
      substitutions: plan.substitutions,
    };
  });
}
