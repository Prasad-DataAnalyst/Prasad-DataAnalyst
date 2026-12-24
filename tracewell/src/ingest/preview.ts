/**
 * The import preview: sniff at most PREVIEW_MAX_BYTES, plan the columns, parse up to 200 rows and
 * list every assumption, so the user sees what the import will do before it runs.
 */
import { decodeAll } from '@tw/io';
import { collectAssumptions, detectColumns, detectLatLonCrs } from '@tw/detect';
import { sniffCsvText } from '@tw/formats-csv';
import { sniffGeoTiff } from '@tw/formats-geotiff';
import { sniffXlsxWith } from '@tw/formats-xlsx';
import {
  EngineError,
  PREVIEW_MAX_BYTES,
  type ByteSource,
  type CellValue,
  type ColumnOverride,
  type ColumnRole,
  type CrsRef,
  type Detection,
  type FormatOptions,
  type ImportPreview,
  type JsonValue,
  type LogicalType,
  type RawRow,
  type SheetInfo,
  type SniffResult,
  type UnitNames,
  type XlsxOptions,
  tx,
} from '@tw/model';
import { FORMAT_SNIFF_BYTES, detectFormat, importerFor } from './format';
import { detectOptionsFor, rowParser } from './options';
import { applyOverrides } from './overrides';
import { datasetNameFor, type ImportSpec } from './spec';

export const PREVIEW_ROWS = 200;
const SAMPLE_ROWS = 1000;

function userDetection<T extends JsonValue>(value: T, evidence: string): Detection<JsonValue> {
  return { value, confidence: 'high', assumed: false, source: 'user', method: 'user-override', evidence };
}

function sameOptions(a: FormatOptions, b: FormatOptions): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Re-sniffs a CSV/TSV head with the user's settings; the encoding is taken as given. */
async function resniffCsv(src: ByteSource, options: Extract<FormatOptions, { csv: unknown }>, base: SniffResult) {
  const head = await src.slice(0, Math.min(src.size, PREVIEW_MAX_BYTES));
  const { csv } = options;
  const text = decodeAll(head, csv.encoding, csv.bomLength);
  const result = sniffCsvText(text, {
    encoding: csv.encoding,
    bomLength: csv.bomLength,
    fileName: src.name,
    truncated: src.size > head.byteLength,
    overrides: {
      delimiter: csv.delimiter,
      skipLines: csv.skipLines,
      headerRows: csv.headerRows,
      decimalSeparator: csv.decimalSeparator,
      thousandsSeparator: csv.thousandsSeparator,
    },
  });
  const encoding =
    base.detections['encoding']?.value === csv.encoding
      ? base.detections['encoding']
      : userDetection(csv.encoding, 'Chosen by the user in the import settings.');
  return {
    ...result,
    format: options.format,
    options,
    detections: { ...(encoding === undefined ? {} : { encoding }), ...result.detections },
    notes: result.notes,
  } satisfies SniffResult;
}

/** Re-reads a GeoJSON file with the user's options: the sample is what the full import will see. */
async function resniffByReading(src: ByteSource, options: FormatOptions, base: SniffResult): Promise<SniffResult> {
  const importer = importerFor(options.format);
  const ctl = new AbortController();
  const ctx = { signal: ctl.signal, onBytes: () => undefined, note: () => undefined };
  const take = async (opts: FormatOptions, n: number): Promise<RawRow[]> => {
    const rows: RawRow[] = [];
    for await (const batch of importer.read(src, opts, ctx)) {
      for (const r of batch.rows) {
        if (rows.length >= n) break;
        rows.push(r);
      }
      if (rows.length >= n) break;
    }
    return rows;
  };
  const sampleRows = await take(options, SAMPLE_ROWS);
  return { ...base, options, sampleRows };
}

async function sniffSource(src: ByteSource, options: FormatOptions | undefined): Promise<SniffResult> {
  const head = await src.slice(0, Math.min(src.size, FORMAT_SNIFF_BYTES));
  const format = options?.format ?? detectFormat(head, src.name).value;
  const importer = importerFor(format);
  let sniff = await importer.sniff(src);
  if (format === 'csv' || format === 'tsv') sniff = { ...sniff, format };
  if (options === undefined || sameOptions(options, sniff.options)) return sniff;
  if (options.format === 'csv' || options.format === 'tsv') return resniffCsv(src, options, sniff);
  if (options.format !== sniff.options.format) {
    throw new EngineError(
      'FORMAT_UNSUPPORTED',
      tx`The file was recognised as ${sniff.options.format.toUpperCase()}, so ${options.format.toUpperCase()} settings cannot be applied.`,
      tx`Choose settings for the detected format, or check that the right file was selected.`,
      { detected: sniff.options.format, requested: options.format },
    );
  }
  if (options.format === 'xlsx') return sniffXlsxWith(src, options, sniff);
  // Another image of a GeoTIFF has its own size, sample and row count.
  if (options.format === 'geotiff') return sniffGeoTiff(src, options.geotiff.image);
  return resniffByReading(src, options, sniff);
}

function crsFor(sniff: SniffResult, plans: ImportSpec['columns']): Detection<CrsRef> | null {
  const fromFile = sniff.detections['crs'];
  if (fromFile !== undefined && fromFile.value !== null) return fromFile as unknown as Detection<CrsRef>;
  return detectLatLonCrs(plans);
}

/** The 0-based row a sheet's default table's data starts on, from its range and header rows. */
function dataStartOf(info: SheetInfo): number | null {
  const table = info.tables[info.defaultTable];
  const first = /^[A-Z]+(\d+)/.exec(table?.range ?? '')?.[1];
  return table === undefined || first === undefined ? null : Number(first) - 1 + table.headerRows;
}

/**
 * The rows of a workbook's table, estimated from the used range of its sheet, which ends on the
 * sheet's last row; sheets read as one add up (D-48).
 */
function workbookRows(x: XlsxOptions, sheets: readonly SheetInfo[]): number | null {
  let total = 0;
  for (const name of x.sheets ?? [x.sheet]) {
    const info = sheets.find((s) => s.name === name);
    const last = /(\d+)$/.exec(info?.dimension ?? '')?.[1];
    if (info === undefined || last === undefined) return null;
    const start = name === x.sheet ? x.dataStartRow : (dataStartOf(info) ?? x.dataStartRow);
    total += Math.max(0, Number(last) - start);
  }
  return total;
}

function estimateRows(src: ByteSource, sniff: SniffResult): number | null {
  const n = sniff.sampleRows.length;
  if (src.size <= PREVIEW_MAX_BYTES && n < SAMPLE_ROWS) return n;
  if (sniff.format === 'xlsx') {
    return sniff.options.format === 'xlsx' ? workbookRows(sniff.options.xlsx, sniff.sheets ?? []) : null;
  }
  if (
    sniff.format === 'parquet' ||
    sniff.format === 'flatgeobuf' ||
    sniff.format === 'shapefile' ||
    sniff.format === 'geopackage' ||
    sniff.format === 'geotiff'
  ) {
    // The footer, or the header, states the row count exactly; a GeoTIFF's when its sniff read it all.
    const rows = sniff.detections['rowCount']?.value;
    return typeof rows === 'number' ? rows : null;
  }
  if (sniff.format === 'geojson' || sniff.format === 'kml' || sniff.format === 'json' || n === 0) return null;
  const avg =
    sniff.sampleRows.reduce(
      (sum, r) => sum + r.fields.reduce<number>((s, f) => s + (f === null ? 0 : String(f).length + 1), 1),
      0,
    ) / n;
  return avg > 0 ? Math.round(src.size / avg) : null;
}

/** Rough in-memory size of a parsed cell, used only for the preview's budget warning. */
const BYTES_PER_CELL = 16;
const DEFAULT_PREVIEW_BUDGET = 1.5 * 1024 ** 3;

export async function previewSource(
  src: ByteSource,
  o: {
    options?: FormatOptions;
    columnOverrides?: ColumnOverride[];
    memoryBudgetBytes?: number;
    /** The release of the unit registry whose names the headers are read by, for work recorded with it (D-53). */
    unitNames?: UnitNames;
  } = {},
): Promise<ImportPreview & { spec: Omit<ImportSpec, 'fileId'> }> {
  const sniff = await sniffSource(src, o.options);
  const declared = sniff.detections['columnTypes']?.value;
  const roles = sniff.detections['columnRoles']?.value;
  const planned = detectColumns(sniff.header, sniff.sampleRows, {
    ...detectOptionsFor(sniff.options),
    ...(Array.isArray(declared) ? { declaredTypes: declared as (LogicalType | null)[] } : {}),
    ...(Array.isArray(roles) ? { declaredRoles: roles as (ColumnRole | null)[] } : {}),
    ...(o.unitNames === undefined ? {} : { unitNames: o.unitNames }),
  });
  const base: Omit<ImportSpec, 'fileId'> = {
    fileName: src.name,
    size: src.size,
    options: sniff.options,
    columns: planned,
    detections: sniff.detections,
    crs: null,
    datasetName: datasetNameFor(src.name),
  };
  const withOverrides = applyOverrides(base, o.columnOverrides ?? []);
  const spec = { ...withOverrides, crs: crsFor(sniff, withOverrides.columns) };

  const parse = rowParser(spec.columns, spec.options);
  const rows: CellValue[][] = sniff.sampleRows
    .slice(0, PREVIEW_ROWS)
    .map((r) => parse(r).map((c) => (c.ok ? c.value : null)));
  const extra =
    spec.crs === null ? spec.detections : { ...spec.detections, crs: spec.crs as unknown as Detection<JsonValue> };
  const estimatedRows = estimateRows(src, sniff);
  const budget = o.memoryBudgetBytes ?? DEFAULT_PREVIEW_BUDGET;
  return {
    previewId: `pv_${src.size}_${spec.columns.length}`,
    fileName: src.name,
    size: src.size,
    sniff,
    columns: spec.columns,
    rows,
    crs: spec.crs,
    assumptions: collectAssumptions('preview', spec.columns, extra),
    estimatedRows,
    exceedsBudget: estimatedRows !== null && estimatedRows * spec.columns.length * BYTES_PER_CELL > budget,
    spec,
  };
}
