/** Table schemas (SAD section 7.4): what each column is, and how sure the engine is about it. */
import type { Detection } from './detection';
import type { ColumnId, DatasetId, FileId, StepId } from './ids';
import type { JsonLayout } from './formats';
import type { LogicalType } from './values';

/** 'quality': each row's quality code from the system that recorded it (SAD decision D-49). */
export type ColumnRole =
  | 'measure'
  | 'id'
  | 'time'
  | 'latitude'
  | 'longitude'
  | 'easting'
  | 'northing'
  | 'geometry'
  | 'unit'
  | 'text'
  | 'quality';

export type QuantityKind =
  | 'length'
  | 'area'
  | 'volume'
  | 'std_volume'
  | 'mass'
  | 'mass_co2e'
  | 'time'
  | 'temperature'
  | 'temperature_diff'
  | 'pressure_abs'
  | 'pressure_gauge'
  | 'pressure_diff'
  | 'energy'
  | 'calorific_mass'
  | 'calorific_volume'
  | 'calorific_std_volume'
  | 'calorific_molar'
  | 'mass_per_energy'
  | 'co2e_per_energy'
  | 'power'
  | 'density'
  | 'std_density'
  | 'molar_mass'
  | 'mass_rate'
  | 'volume_rate'
  | 'std_volume_rate'
  | 'energy_rate'
  | 'fraction'
  | 'fraction_rate'
  | 'velocity'
  | 'dimensionless';

/**
 * How dates are written: 'd-mon-y' is a day, an English month name and a year ('17-Dec-26',
 * '17 December 2026'); 'unix-s' and 'unix-ms' are whole seconds or milliseconds since
 * 1970-01-01T00:00:00Z, Unix time (SAD decision D-49).
 */
export type DateFormat = 'iso' | 'dmy' | 'mdy' | 'ymd-slash' | 'd-mon-y' | 'excel-serial' | 'unix-s' | 'unix-ms';

/** How datetimes without an explicit zone are read; naive values are taken as UTC (rule TW-TIME-004). */
export type TimezoneMode = 'utc' | 'offset' | 'naive-assumed-utc';

/** Coordinate reference system, held at dataset level (SAD section 7.6). Slice 1 records it but never transforms. */
export interface CrsRef {
  code: 'OGC:CRS84' | 'EPSG:4326' | `EPSG:${number}` | 'unknown';
  source:
    | 'rfc7946-default'
    | 'geojson-crs-member'
    | 'flatgeobuf-header'
    | 'kml-specification'
    | 'shapefile-prj'
    | 'geopackage-srs'
    | 'geotiff-keys'
    | 'assumed-latlon'
    | 'user';
}

export interface ColumnSchema {
  id: ColumnId;
  name: string;
  /** The original header cell texts, top to bottom (more than one for a flattened multi-row header). */
  sourceHeader: string[];
  /** 0-based field position in the source row. */
  sourceIndex: number;
  type: Detection<LogicalType>;
  role: Detection<ColumnRole>;
  unit: Detection<string | null>;
  quantity: QuantityKind | null;
  nullMarkers: Detection<string[]>;
  dateFormat?: Detection<DateFormat>;
  timezone?: Detection<TimezoneMode>;
  decimalSeparator?: Detection<'.' | ','>;
  /** Set on columns added by a `convert_unit` step in 'add_column' mode. */
  derivedFrom?: { column: ColumnId; step: StepId };
}

/** A column as planned by detection, before any step can derive from it. */
export type ColumnPlan = Omit<ColumnSchema, 'derivedFrom'>;

export type SourceFormat =
  | 'csv'
  | 'tsv'
  | 'xlsx'
  | 'geojson'
  | 'json'
  | 'parquet'
  | 'flatgeobuf'
  | 'kml'
  | 'shapefile'
  | 'geopackage'
  | 'geotiff';

/**
 * Sheets read as one dataset (SAD decision D-48): the sheets in the order read, the source index of
 * the column added to every row, and the cell each sheet's date was read from into it; without a
 * cell, the column holds the sheets' names.
 */
export interface SheetStack {
  sheets: string[];
  column: number;
  cell?: string;
}

export interface TableSchema {
  datasetId: DatasetId;
  name: string;
  /**
   * `sheet` is set for workbooks, `layout` for JSON (it decides how rows are located). A workbook's
   * `firstCol` is the sheet column of the table's first column when that is not column A, and
   * `stack` is set when several sheets were read as one (D-48).
   */
  source: {
    fileId: FileId;
    fileName: string;
    format: SourceFormat;
    sheet?: string;
    firstCol?: number;
    stack?: SheetStack;
    layout?: JsonLayout;
  };
  rowCount: number;
  columns: ColumnSchema[];
  crs: Detection<CrsRef> | null;
  geometryColumn: ColumnId | null;
  /** True when the import stopped at the memory budget (TW-IMP-006). */
  partial: boolean;
}
