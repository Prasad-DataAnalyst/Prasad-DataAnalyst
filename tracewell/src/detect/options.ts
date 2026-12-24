import type { ColumnRole, LogicalType, UnitNames } from '@tw/model';

/** Settings detection needs from the file's dialect, found earlier by the format reader. */
export interface DetectOptions {
  decimalSeparator: '.' | ',';
  thousandsSeparator: '' | ',' | '.' | ' ';
  /** True for GeoJSON: rows carry a geometry, planned as one extra column after the properties. */
  geometryColumn?: boolean;
  /**
   * The type the file itself gives each column, by position (a GeoTIFF's samples, say); a column
   * the file gives no type, or past the list, has its type inferred from the sample as usual.
   */
  declaredTypes?: readonly (LogicalType | null)[];
  /**
   * What the file itself says each column holds, by position (a GeoTIFF's cell row and column,
   * which identify the cell, say); a column the file says nothing of, or past the list, has its
   * role detected as usual.
   */
  declaredRoles?: readonly (ColumnRole | null)[];
  /** The release of the unit registry whose names a header is read by; the current one's when left out. */
  unitNames?: UnitNames;
}

/** Type inference and role detection look at no more rows than this (SAD section 7.2). */
export const SAMPLE_LIMIT = 10_000;
