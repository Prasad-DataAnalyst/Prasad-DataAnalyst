/**
 * Human-readable source locators (SAD sections 7.1 and 9.3): 'line 1042, field 3' for delimited
 * text, 'Sheet1!C17' for workbooks, 'feature 12, property "rate"' for GeoJSON, 'record 12, key
 * "rate"' for JSON ('line 13, key "rate"' for JSON Lines), 'row 12, column "rate"' for Parquet and
 * 'cell at row 4, column 7, band 1' for a GeoTIFF (the row and column come from the locator).
 */
import type { ColumnSchema, TableSchema } from '@tw/model';

/** 0 -> 'A', 25 -> 'Z', 26 -> 'AA', 51 -> 'AZ' (bijective base 26, as spreadsheets number columns). */
export function columnLetters(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** Sheet names other than plain words are quoted, with apostrophes doubled, as in a spreadsheet formula. */
function sheetRef(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`;
}

/**
 * The locator of a row, or of one cell when `column` is given. For workbooks the column's
 * `sourceIndex` is read as its 0-based sheet column, and `srcLoc` is the 1-based sheet row.
 */
export function locator(schema: TableSchema, srcLoc: number, column?: ColumnSchema): string {
  switch (schema.source.format) {
    case 'csv':
    case 'tsv':
      return column === undefined ? `line ${srcLoc}` : `line ${srcLoc}, field ${column.sourceIndex + 1}`;
    case 'xlsx': {
      const sheet = sheetRef(schema.source.sheet ?? 'Sheet1');
      return column === undefined ? `${sheet} row ${srcLoc}` : `${sheet}!${columnLetters(column.sourceIndex)}${srcLoc}`;
    }
    case 'geojson':
    case 'flatgeobuf':
      return column === undefined ? `feature ${srcLoc}` : `feature ${srcLoc}, ${geoJsonMember(schema, column)}`;
    case 'geopackage':
      return column === undefined
        ? `feature ${srcLoc}`
        : `feature ${srcLoc}, ${column.id === schema.geometryColumn ? 'geometry' : `field ${JSON.stringify(sourceName(column))}`}`;
    case 'shapefile':
      return column === undefined
        ? `record ${srcLoc}`
        : `record ${srcLoc}, ${column.id === schema.geometryColumn ? 'geometry' : `field ${JSON.stringify(sourceName(column))}`}`;
    case 'kml':
      return column === undefined
        ? `placemark ${srcLoc}`
        : `placemark ${srcLoc}, ${column.id === schema.geometryColumn ? 'geometry' : `field ${JSON.stringify(sourceName(column))}`}`;
    case 'json': {
      const at = `${schema.source.layout === 'lines' ? 'line' : 'record'} ${srcLoc}`;
      return column === undefined ? at : `${at}, key ${JSON.stringify(sourceName(column))}`;
    }
    case 'parquet':
      return column === undefined ? `row ${srcLoc}` : `row ${srcLoc}, column ${JSON.stringify(sourceName(column))}`;
    case 'geotiff': {
      const at = `cell at row ${Math.floor(srcLoc / GEOTIFF_ROW_STRIDE)}, column ${srcLoc % GEOTIFF_ROW_STRIDE}`;
      return column === undefined ? at : `${at}, ${geoTiffField(column)}`;
    }
  }
}

/** A GeoTIFF cell's locator is its row times this, plus its column. */
const GEOTIFF_ROW_STRIDE = 65_536;

/** A GeoTIFF column: a band by number, else what the reader computed (row, column, coordinates). */
function geoTiffField(column: ColumnSchema): string {
  const name = sourceName(column);
  const band = /^band_(\d+)$/.exec(name);
  return band === null ? name : `band ${band[1]}`;
}

/** The column's name in the source file, before any renaming. */
function sourceName(column: ColumnSchema): string {
  return column.sourceHeader[0] ?? column.name;
}

function geoJsonMember(schema: TableSchema, column: ColumnSchema): string {
  if (column.id === schema.geometryColumn) return 'geometry';
  return `property ${JSON.stringify(sourceName(column))}`;
}
