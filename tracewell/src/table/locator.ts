/**
 * Human-readable source locators (SAD sections 7.1 and 9.3): 'line 1042, field 3' for delimited
 * text, 'Sheet1!C17' for workbooks, 'feature 12, property "rate"' for GeoJSON, 'record 12, key
 * "rate"' for JSON ('line 13, key "rate"' for JSON Lines), 'row 12, column "rate"' for Parquet and
 * 'cell at row 4, column 7, band 1' for a GeoTIFF (the row and column come from the locator).
 */
import { SHEET_ROW_STRIDE, tx, verbatim, type ColumnSchema, type Msg, type TableSchema } from '@tw/model';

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
 * `sourceIndex` counts from the table's first column (`source.firstCol`), and `srcLoc` is the
 * 1-based sheet row, after the sheet's position times SHEET_ROW_STRIDE for sheets read as one.
 */
export function locator(schema: TableSchema, srcLoc: number, column?: ColumnSchema): string {
  return locatorText(schema, srcLoc, column).text;
}

/**
 * The locator with its template and values, for the interface to translate (UI-09, D-29). A
 * workbook cell's reference, such as Sheet1!C17, reads the same in every language and is its own
 * value.
 */
export function locatorText(schema: TableSchema, srcLoc: number, column?: ColumnSchema): Msg {
  switch (schema.source.format) {
    case 'csv':
    case 'tsv':
      return column === undefined ? tx`line ${srcLoc}` : tx`line ${srcLoc}, field ${column.sourceIndex + 1}`;
    case 'xlsx': {
      // Sheets read as one locate a row by the sheet's position among them (D-48).
      const stack = schema.source.stack;
      const k = stack === undefined ? 0 : Math.floor(srcLoc / SHEET_ROW_STRIDE);
      const row = stack === undefined ? srcLoc : srcLoc % SHEET_ROW_STRIDE;
      const sheet = sheetRef(stack?.sheets[k] ?? schema.source.sheet ?? 'Sheet1');
      if (column === undefined) return tx`${sheet} row ${row}`;
      if (stack !== undefined && column.sourceIndex === stack.column) {
        // The added column: the cell the sheet's date came from, or the sheet its name names.
        return verbatim(stack.cell === undefined ? sheet : `${sheet}!${stack.cell}`);
      }
      return verbatim(`${sheet}!${columnLetters((schema.source.firstCol ?? 0) + column.sourceIndex)}${row}`);
    }
    case 'geojson':
    case 'flatgeobuf':
      if (column === undefined) return tx`feature ${srcLoc}`;
      return column.id === schema.geometryColumn
        ? tx`feature ${srcLoc}, geometry`
        : tx`feature ${srcLoc}, property ${JSON.stringify(sourceName(column))}`;
    case 'geopackage':
      if (column === undefined) return tx`feature ${srcLoc}`;
      return column.id === schema.geometryColumn
        ? tx`feature ${srcLoc}, geometry`
        : tx`feature ${srcLoc}, field ${JSON.stringify(sourceName(column))}`;
    case 'shapefile':
      if (column === undefined) return tx`record ${srcLoc}`;
      return column.id === schema.geometryColumn
        ? tx`record ${srcLoc}, geometry`
        : tx`record ${srcLoc}, field ${JSON.stringify(sourceName(column))}`;
    case 'kml':
      if (column === undefined) return tx`placemark ${srcLoc}`;
      return column.id === schema.geometryColumn
        ? tx`placemark ${srcLoc}, geometry`
        : tx`placemark ${srcLoc}, field ${JSON.stringify(sourceName(column))}`;
    case 'json': {
      const key = column === undefined ? null : JSON.stringify(sourceName(column));
      if (schema.source.layout === 'lines') return key === null ? tx`line ${srcLoc}` : tx`line ${srcLoc}, key ${key}`;
      return key === null ? tx`record ${srcLoc}` : tx`record ${srcLoc}, key ${key}`;
    }
    case 'parquet':
      return column === undefined ? tx`row ${srcLoc}` : tx`row ${srcLoc}, column ${JSON.stringify(sourceName(column))}`;
    case 'geotiff': {
      const row = Math.floor(srcLoc / GEOTIFF_ROW_STRIDE);
      const col = srcLoc % GEOTIFF_ROW_STRIDE;
      if (column === undefined) return tx`cell at row ${row}, column ${col}`;
      // A band by number, else what the reader computed (row, column, coordinates).
      const name = sourceName(column);
      const band = /^band_(\d+)$/.exec(name)?.[1];
      return band === undefined
        ? tx`cell at row ${row}, column ${col}, ${name}`
        : tx`cell at row ${row}, column ${col}, band ${band}`;
    }
  }
}

/** A GeoTIFF cell's locator is its row times this, plus its column. */
const GEOTIFF_ROW_STRIDE = 65_536;

/** The column's name in the source file, before any renaming. */
function sourceName(column: ColumnSchema): string {
  return column.sourceHeader[0] ?? column.name;
}
