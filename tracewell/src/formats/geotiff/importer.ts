/**
 * The GeoTIFF Importer used by ingest: one image of a GeoTIFF or Cloud Optimized GeoTIFF, a row
 * per cell that holds data.
 *
 * The image is the full resolution unless the options name an overview; by default the first
 * image within the limits (GEOTIFF_MAX_CELLS cells, GEOTIFF_MAX_SAMPLES values, GEOTIFF_MAX_SIDE
 * cells on a side) is read, and the choice of an overview is an assumption. Each row holds the
 * cell's row and column (0-based), the coordinates of its centre when the file places its cells,
 * then one value per band. A band equal to the GDAL_NODATA value, or NaN, is empty (null); a cell
 * whose bands are all empty is not a row. A cell's source locator is its row times 65,536 plus
 * its column, and the rows come in row order.
 *
 * Coordinates come from the tie point and pixel scale, or the model transformation, of the
 * full-resolution image; an overview's cells are placed by scaling it. The CRS is the EPSG code
 * of the GeoKeys, recorded and never applied. The column types are the file's: the row, column
 * and whole-number bands as whole numbers, the coordinates and floating-point bands as numbers.
 */
import {
  BATCH_ROWS,
  EngineError,
  detection,
  type ByteSource,
  type ColumnRole,
  type CrsRef,
  type Detection,
  type FormatOptions,
  type Importer,
  type JsonValue,
  type LogicalType,
  type RawBatch,
  type RawField,
  type RawRow,
  type ReadContext,
  type SniffResult,
  tx,
} from '@tw/model';
import { decompress, sampleReader, undoPredictor, type Sample } from './decode';
import {
  GEOTIFF_MAX_CELLS,
  GEOTIFF_MAX_SAMPLES,
  GEOTIFF_MAX_SIDE,
  MAX_TAG_VALUES,
  TiffFormatError,
  chunksOf,
  compressionLabel,
  openTiff,
  readAt,
  unreadable,
  type GeoKeys,
  type TiffFile,
  type TiffImage,
} from './tiff';

/** Rows in a preview sample (SniffResult.sampleRows). */
const SAMPLE_ROWS = 1000;

/** A cell's source locator is its row times this, plus its column. */
export const GEOTIFF_ROW_STRIDE = 65_536;

const REWRITE_FIX = tx`Save it again with gdal_translate -co COMPRESS=DEFLATE, or from QGIS with Export › Save As and Deflate compression, then import the new file.`;

function parseFailed(e: unknown): EngineError {
  if (e instanceof EngineError) return e;
  const why = e instanceof Error ? e.message : String(e);
  return new EngineError(
    'PARSE_FAILED',
    tx`The GeoTIFF file does not parse: ${why}.`,
    tx`Export the raster again as a GeoTIFF from the GIS tool, then import the new copy.`,
  );
}

function aborted(signal: AbortSignal): void {
  if (signal.aborted)
    throw new EngineError('CANCELLED', tx`The import was cancelled.`, tx`Start the import again when you are ready.`);
}

function formatCount(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function plural(n: number, one: string, many: string): string {
  return `${formatCount(n)} ${n === 1 ? one : many}`;
}

function sizeText(image: TiffImage): string {
  return `${formatCount(image.width)} × ${formatCount(image.height)}`;
}

function imageName(index: number): string {
  return index === 0 ? 'the full-resolution image' : `overview ${index}`;
}

// ---------------------------------------------------------------------------------------------
// Limits and the image read

interface Layout {
  across: number;
  down: number;
  planes: number;
  /** Samples of a cell in one chunk: all of them, or one per plane. */
  perChunk: number;
  rowBytes: number;
  chunks: number;
}

function layoutOf(image: TiffImage): Layout {
  const across = Math.ceil(image.width / image.chunkWidth);
  const down = Math.ceil(image.height / image.chunkHeight);
  const planes = image.planar === 2 ? image.samples : 1;
  const perChunk = image.planar === 2 ? 1 : image.samples;
  return {
    across,
    down,
    planes,
    perChunk,
    rowBytes: Math.ceil((image.chunkWidth * perChunk * image.bits) / 8),
    chunks: across * down * planes,
  };
}

/** Why an import does not read the image, as the end of a sentence, or null when it does. */
function overLimit(image: TiffImage): string | null {
  const cells = image.width * image.height;
  if (cells > GEOTIFF_MAX_CELLS) {
    return `it has ${formatCount(cells)} cells, more than the ${formatCount(GEOTIFF_MAX_CELLS)} an import reads`;
  }
  if (cells * image.samples > GEOTIFF_MAX_SAMPLES) {
    return `its ${formatCount(cells)} cells of ${formatCount(image.samples)} bands hold ${formatCount(cells * image.samples)} values, more than the ${formatCount(GEOTIFF_MAX_SAMPLES)} an import reads`;
  }
  if (image.width > GEOTIFF_MAX_SIDE || image.height > GEOTIFF_MAX_SIDE) {
    return `it is ${sizeText(image)} cells, longer than ${formatCount(GEOTIFF_MAX_SIDE)} cells on a side`;
  }
  const { chunks } = layoutOf(image);
  if (chunks > MAX_TAG_VALUES) {
    return `it is cut into ${formatCount(chunks)} ${image.tiled ? 'tiles' : 'strips'}, more than the ${formatCount(MAX_TAG_VALUES)} an import reads`;
  }
  return null;
}

/** The image an import reads unless the options say otherwise: the first within the limits. */
function defaultImage(file: TiffFile): TiffImage {
  const image = file.images.find((i) => overLimit(i) === null);
  if (image !== undefined) return image;
  const full = file.images[0] as TiffImage;
  throw new EngineError(
    'FORMAT_UNSUPPORTED',
    tx`The GeoTIFF is too large to import: ${overLimit(full) ?? ''}, and it has no overview within the limits.`,
    tx`Cut out the area you need, or add overviews, with gdal_translate -srcwin or gdaladdo, then import the new file.`,
  );
}

function chosenImage(file: TiffFile, wanted: number): TiffImage {
  const image = file.images[wanted];
  if (image === undefined) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The GeoTIFF has no image ${wanted}: it holds the full-resolution image and ${file.images.length - 1} overviews.`,
      tx`Choose one of its images in the import settings.`,
    );
  }
  const over = overLimit(image);
  if (over !== null) {
    throw new EngineError(
      'FORMAT_UNSUPPORTED',
      tx`The GeoTIFF's image ${wanted} is too large to import: ${over}.`,
      tx`Choose a smaller overview in the import settings, or cut out the area you need with gdal_translate -srcwin.`,
    );
  }
  return image;
}

// ---------------------------------------------------------------------------------------------
// No data

const DECIMAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

interface Nodata {
  /** True when the sample is the file's no-data value. */
  test(v: Sample): boolean;
  evidence: string;
}

function intRange(image: TiffImage): [bigint, bigint] {
  const bits = BigInt(image.bits);
  return image.kind === 'int' ? [-(1n << (bits - 1n)), (1n << (bits - 1n)) - 1n] : [0n, (1n << bits) - 1n];
}

function nodataOf(file: TiffFile, image: TiffImage): Nodata {
  const text = file.nodata;
  const float = image.kind === 'float';
  const leftOut = 'a cell whose bands are all empty is not imported';
  if (text === null) {
    return {
      test: () => false,
      evidence: float
        ? `The file names no no-data value, so only NaN makes a band empty; ${leftOut}.`
        : 'The file names no no-data value, so every cell is imported.',
    };
  }
  const t = text.trim();
  const marks = `The GDAL_NODATA tag marks ${t} as no data: a band holding it is empty, and ${leftOut}.`;
  const never = (why: string): Nodata => ({
    test: () => false,
    evidence: `The GDAL_NODATA tag holds ${JSON.stringify(t)}, ${why}, so ${float ? `only NaN makes a band empty; ${leftOut}` : 'every cell is imported'}.`,
  });
  if (/^[+-]?nan$/i.test(t)) {
    return float
      ? { test: (v) => typeof v === 'number' && Number.isNaN(v), evidence: marks }
      : never('which no whole number can be');
  }
  if (/^[+-]?inf(?:inity)?$/i.test(t)) {
    const inf = t.startsWith('-') ? -Infinity : Infinity;
    return float ? { test: (v) => v === inf, evidence: marks } : never('which no whole number can be');
  }
  if (!DECIMAL.test(t)) return never('which is not a number');
  const nd = Number(t);
  if (float) {
    const target = image.bits === 32 ? Math.fround(nd) : nd;
    return { test: (v) => v === target, evidence: marks };
  }
  // Whole numbers: the value must be one the samples can hold.
  let exact: bigint | null = null;
  if (/^[+-]?\d+$/.test(t)) exact = BigInt(t);
  else if (Number.isInteger(nd) && Math.abs(nd) <= Number.MAX_SAFE_INTEGER) exact = BigInt(nd);
  const [min, max] = intRange(image);
  if (exact === null || exact < min || exact > max) {
    return never(`which no ${image.bits}-bit ${image.kind === 'int' ? 'signed ' : ''}whole number can be`);
  }
  // A 64-bit sample past 2^53 comes as its digits, so the value is compared as digits there.
  const n = Number(exact);
  const digits = exact.toString();
  const safe = exact <= BigInt(Number.MAX_SAFE_INTEGER) && exact >= BigInt(-Number.MAX_SAFE_INTEGER);
  return { test: safe ? (v) => v === n : (v) => v === digits, evidence: marks };
}

// ---------------------------------------------------------------------------------------------
// Coordinates and the CRS

function modelOf(keys: GeoKeys | null): number | null {
  if (keys === null || keys.damaged) return null;
  return keys.model ?? (keys.projected !== null ? 1 : keys.geographic !== null ? 2 : null);
}

/** The names of the coordinate columns: by the GeoKeys' model type. */
function axesOf(file: TiffFile): [string, string] {
  const model = modelOf(file.keys);
  if (model === 1) return ['easting', 'northing'];
  if (model === 2) return ['longitude', 'latitude'];
  return ['x', 'y'];
}

type Placer = (row: number, column: number) => [number, number];

/** The centre of a cell of `image` in model coordinates, or null when the file places nothing. */
function placerOf(file: TiffFile, image: TiffImage): Placer | null {
  const g = file.georeferencing;
  if (g.kind !== 'scale' && g.kind !== 'matrix') return null;
  const full = file.images[0] as TiffImage;
  const w0 = full.width;
  const h0 = full.height;
  const wk = image.width;
  const hk = image.height;
  // A PixelIsPoint file's raster coordinates name cell centres, half a cell from the corners.
  const shift = file.keys?.raster === 2 ? 0.5 : 0;
  const settle = (x: number) => (x === 0 ? 0 : x);
  if (g.kind === 'scale') {
    const [ti, tj, tx0, ty0] = g.tiepoint;
    const [sx, sy] = g.scale;
    return (r, c) => {
      const i = ((c + 0.5) * w0) / wk - shift;
      const j = ((r + 0.5) * h0) / hk - shift;
      return [settle(tx0 + (i - ti) * sx), settle(ty0 - (j - tj) * sy)];
    };
  }
  const [a, b, d, e, f, h] = g.matrix;
  return (r, c) => {
    const i = ((c + 0.5) * w0) / wk - shift;
    const j = ((r + 0.5) * h0) / hk - shift;
    return [settle(a * i + b * j + d), settle(e * i + f * j + h)];
  };
}

function crsDetection(file: TiffFile): Detection<CrsRef> {
  const keys = file.keys;
  const found = (code: CrsRef['code'], evidence: string) =>
    detection<CrsRef>({ code, source: 'geotiff-keys' }, 'high', 'geotiff-keys', evidence);
  const unknown = (evidence: string) =>
    detection<CrsRef>({ code: 'unknown', source: 'geotiff-keys' }, 'low', 'geotiff-keys', evidence);
  if (keys === null)
    return unknown('The GeoTIFF places its cells but has no GeoKeys, so the coordinate reference system is not known.');
  if (keys.damaged)
    return unknown("The GeoTIFF's GeoKey directory does not parse, so the coordinate reference system is not known.");
  const named = keys.citation === null ? '' : ` (${keys.citation})`;
  const model = modelOf(keys);
  if (model === 1 || model === 2) {
    const code = model === 1 ? keys.projected : keys.geographic;
    const what = model === 1 ? 'projected' : 'geographic';
    if (code !== null && code >= 1 && code <= 32766) {
      return found(`EPSG:${code}`, `The GeoKeys give the ${what} coordinate reference system EPSG:${code}${named}.`);
    }
    if (code === 32767)
      return unknown(`The GeoKeys describe a user-defined ${what} system${named}, which has no EPSG code.`);
    return unknown(`The GeoKeys say the coordinates are ${what} but give no EPSG code${named}.`);
  }
  if (model === 3)
    return unknown(`The GeoKeys say the coordinates are geocentric${named}, which is not a system the import records.`);
  return unknown(`The GeoKeys give no model type${named}, so the coordinate reference system is not known.`);
}

// ---------------------------------------------------------------------------------------------
// Reading cells

interface Plan {
  file: TiffFile;
  image: TiffImage;
  layout: Layout;
  offsets: number[];
  counts: number[];
  read: (view: DataView, at: number) => Sample;
  nodata: Nodata;
  /** A missing strip or tile (no bytes) is all no data when the file names a value, else 0. */
  missing: Sample | null;
  place: Placer | null;
}

async function planOf(src: ByteSource, file: TiffFile, image: TiffImage): Promise<Plan> {
  const why = await unreadable(image);
  if (why !== null) {
    throw new EngineError('FORMAT_UNSUPPORTED', tx`The GeoTIFF cannot be read: ${why}.`, REWRITE_FIX);
  }
  const layout = layoutOf(image);
  const { offsets, counts } = await chunksOf(image, layout.chunks);
  const nodata = nodataOf(file, image);
  return {
    file,
    image,
    layout,
    offsets,
    counts,
    read: sampleReader(image.kind, image.bits, image.predictor === 3 ? false : file.littleEndian),
    nodata,
    missing: file.nodata === null ? 0 : null,
    place: placerOf(file, image),
  };
}

function fieldOf(v: Sample): RawField {
  if (typeof v === 'string') return v;
  if (!Number.isFinite(v)) return String(v);
  return v === 0 ? 0 : v;
}

/** The decoded cells of one strip or tile, or null for a missing one. */
async function chunk(
  src: ByteSource,
  plan: Plan,
  index: number,
  rows: number,
  ctx: ReadContext | null,
): Promise<DataView | null> {
  const { image, layout } = plan;
  const offset = plan.offsets[index] as number;
  const count = plan.counts[index] as number;
  if (offset === 0 || count === 0) return null;
  const what = image.tiled ? 'tile' : 'strip';
  if (offset + count > src.size) throw new TiffFormatError(`${what} ${index} runs past the end of the file`);
  const raw = await readAt(src, offset, count);
  ctx?.onBytes(count);
  const size = rows * layout.rowBytes;
  const data = decompress(image.compression, raw, size);
  if (data === null) {
    throw new TiffFormatError(
      `${what} ${index} does not decompress: its ${compressionLabel(image.compression)} data is damaged or ends before its cells`,
    );
  }
  undoPredictor(image.predictor, data, layout.rowBytes, layout.perChunk, image.bits, plan.file.littleEndian);
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

/**
 * The rows of one band of chunks (a strip, or a row of tiles), in row order: each cell with data
 * in at least one band. `cells` counts every cell of the band.
 */
async function chunkRow(src: ByteSource, plan: Plan, cy: number, ctx: ReadContext | null): Promise<RawRow[]> {
  const { image, layout, read, nodata, missing, place } = plan;
  const top = cy * image.chunkHeight;
  const rows = Math.min(image.chunkHeight, image.height - top);
  const decodedRows = image.tiled ? image.chunkHeight : rows;
  const views: (DataView | null)[][] = [];
  for (let p = 0; p < layout.planes; p++) {
    const plane: (DataView | null)[] = [];
    for (let cx = 0; cx < layout.across; cx++) {
      plane.push(await chunk(src, plan, p * layout.across * layout.down + cy * layout.across + cx, decodedRows, ctx));
    }
    views.push(plane);
  }
  const bands = image.samples;
  const bytes = image.bits / 8;
  const sub = image.bits < 8;
  const out: RawRow[] = [];
  const values: (Sample | null)[] = new Array<Sample | null>(bands);
  for (let rr = 0; rr < rows; rr++) {
    const r = top + rr;
    for (let cx = 0; cx < layout.across; cx++) {
      const left = cx * image.chunkWidth;
      const width = Math.min(image.chunkWidth, image.width - left);
      for (let cc = 0; cc < width; cc++) {
        let any = false;
        for (let b = 0; b < bands; b++) {
          const p = image.planar === 2 ? b : 0;
          const s = image.planar === 2 ? 0 : b;
          const view = (views[p] as (DataView | null)[])[cx] ?? null;
          let v: Sample | null;
          if (view === null) v = missing;
          else {
            const k = cc * layout.perChunk + s;
            v = read(view, sub ? rr * layout.rowBytes * 8 + k * image.bits : rr * layout.rowBytes + k * bytes);
            if ((typeof v === 'number' && Number.isNaN(v)) || nodata.test(v)) v = null;
          }
          values[b] = v;
          if (v !== null) any = true;
        }
        if (!any) continue;
        const c = left + cc;
        const fields: RawField[] = [r, c];
        if (place !== null) fields.push(...place(r, c));
        for (const v of values) fields.push(v === null ? null : fieldOf(v));
        out.push({ srcLoc: r * GEOTIFF_ROW_STRIDE + c, fields });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Detections

function sampleText(image: TiffImage): string {
  const bits = `${image.bits}-bit`;
  if (image.kind === 'float') return `${bits} floating-point numbers`;
  return `${bits} ${image.kind === 'int' ? 'signed' : 'unsigned'} whole numbers`;
}

function storageText(image: TiffImage): string {
  const cut = image.tiled
    ? `in tiles of ${formatCount(image.chunkWidth)} × ${formatCount(image.chunkHeight)} cells`
    : `in strips of ${plural(image.chunkHeight, 'row', 'rows')}`;
  if (image.compression === 1) return `${cut}, without compression`;
  const predictor =
    image.predictor === 2
      ? ' and the horizontal predictor'
      : image.predictor === 3
        ? ' and the floating-point predictor'
        : '';
  return `${cut}, compressed with ${compressionLabel(image.compression)}${predictor}`;
}

function bandType(image: TiffImage): LogicalType | null {
  if (image.kind === 'float') return 'number';
  return image.bits <= 32 ? 'integer' : null;
}

export function headerOf(file: TiffFile, image: TiffImage): string[] {
  const coords = placerOf(file, image) === null ? [] : axesOf(file);
  return ['row', 'column', ...coords, ...Array.from({ length: image.samples }, (_, b) => `band_${b + 1}`)];
}

function imagesDetection(file: TiffFile): Detection<JsonValue> {
  const [full, ...overviews] = file.images as [TiffImage, ...TiffImage[]];
  let evidence =
    overviews.length === 0
      ? `The TIFF holds one image of ${sizeText(full)} cells.`
      : `The TIFF holds an image of ${sizeText(full)} cells and ${plural(overviews.length, 'overview', 'overviews')}: ${overviews.map(sizeText).join(', ')}.`;
  if (file.others === 1) {
    evidence +=
      ' It also holds 1 more image (a mask, another page or an overview of other samples), which is not read.';
  } else if (file.others > 1) {
    evidence += ` It also holds ${formatCount(file.others)} more images (masks, other pages or overviews of other samples), which are not read.`;
  }
  return detection(file.images.map(sizeText), 'high', 'tiff-directories', evidence);
}

function imageDetection(file: TiffFile, image: TiffImage, chosen: boolean): Detection<JsonValue> {
  const cells = formatCount(image.width * image.height);
  if (chosen) {
    return {
      value: image.index,
      confidence: 'high',
      assumed: false,
      source: 'user',
      method: 'user-override',
      evidence: `Chosen in the import settings: ${imageName(image.index)}, of ${sizeText(image)} cells (${cells}).`,
    };
  }
  if (image.index === 0) {
    return detection(
      0,
      'high',
      'cell-limit',
      `The full-resolution image is read: ${sizeText(image)} cells (${cells}).`,
    );
  }
  const full = file.images[0] as TiffImage;
  return detection(
    image.index,
    'medium',
    'cell-limit',
    `The full-resolution image is not read because ${overLimit(full) ?? ''}; ${imageName(image.index)}, of ${sizeText(image)} cells (${cells}), is the largest image within the limits.`,
  );
}

function coordinatesDetection(file: TiffFile, image: TiffImage): Detection<JsonValue> {
  const g = file.georeferencing;
  if (g.kind === 'scale' || g.kind === 'matrix') {
    const [x, y] = axesOf(file);
    const by = g.kind === 'scale' ? 'A tie point and a pixel scale place' : 'A model transformation places';
    const point =
      file.keys?.raster === 2 ? ' The file marks its cells as points, so its tie point names a cell centre.' : '';
    const overview =
      image.index > 0 ? " An overview's cells are placed by scaling the full-resolution image's placement." : '';
    return detection(
      `${x}, ${y}`,
      'high',
      'geotiff-georeferencing',
      `${by} the cells; each row gives the centre of its cell as ${x} and ${y}.${point}${overview}`,
    );
  }
  const evidence =
    g.kind === 'control-points'
      ? `The GeoTIFF is placed by ${formatCount(g.count)} control points, which are not read, so the cells have no coordinates.`
      : g.kind === 'invalid'
        ? `The GeoTIFF's placement cannot be used because ${g.why}, so the cells have no coordinates.`
        : "The TIFF has no georeferencing, so the cells have no coordinates; each row gives its cell's row and column.";
  return detection(null, 'high', 'geotiff-georeferencing', evidence);
}

/**
 * What each column holds: the row and column identify the cell, so they are not measurements;
 * coordinates named by the GeoKeys' model type are the axes they name; bands of a known type are
 * measurements. Others (x and y, bands typed from their values) are left to detection.
 */
function rolesDetection(file: TiffFile, image: TiffImage, placed: boolean, typed: boolean): Detection<JsonValue> {
  const [x, y] = axesOf(file);
  const named = placed && x !== 'x';
  const roles: (ColumnRole | null)[] = [
    'id',
    'id',
    ...(placed ? (named ? [x as ColumnRole, y as ColumnRole] : [null, null]) : []),
    ...Array.from({ length: image.samples }, () => (typed ? 'measure' : null)),
  ];
  const parts = [
    'the row and column together identify each cell',
    ...(named ? [`the ${x} and ${y} locate its centre`] : []),
    ...(typed ? ['the bands hold its measurements'] : []),
  ];
  const last = parts.pop() as string;
  const text = parts.length === 0 ? last : `${parts.join(', ')} and ${last}`;
  return detection(roles, 'high', 'tiff-layout', `${text.charAt(0).toUpperCase()}${text.slice(1)}.`);
}

function detectionsOf(
  file: TiffFile,
  image: TiffImage,
  chosen: boolean,
  nodata: Nodata,
  counted: { rows: number; complete: boolean },
): Record<string, Detection<JsonValue>> {
  const placed = placerOf(file, image) !== null;
  const band = bandType(image);
  const detections: Record<string, Detection<JsonValue>> = {
    images: imagesDetection(file),
    image: imageDetection(file, image, chosen),
    bands: detection(
      image.samples,
      'high',
      'tiff-tags',
      `Each cell holds ${plural(image.samples, 'band', 'bands')} of ${sampleText(image)}, stored ${storageText(image)}.`,
    ),
    nodata: detection(file.nodata?.trim() ?? null, 'high', 'gdal-nodata', nodata.evidence),
    coordinates: coordinatesDetection(file, image),
  };
  if (placed) {
    const crs = crsDetection(file);
    detections['crs'] = { ...crs, value: { code: crs.value.code, source: crs.value.source } };
  }
  detections['columnTypes'] = detection(
    [
      'integer',
      'integer',
      ...(placed ? ['number', 'number'] : []),
      ...Array.from({ length: image.samples }, () => band),
    ],
    'high',
    'tiff-tags',
    `The file stores the row and column as whole numbers${placed ? ', the coordinates as numbers' : ''} and the bands as ${sampleText(image)}${band === null ? ', whose type is read from their values' : ''}.`,
  );
  detections['columnRoles'] = rolesDetection(file, image, placed, band !== null);
  if (counted.complete) {
    const cells = image.width * image.height;
    detections['rowCount'] = detection(
      counted.rows,
      'high',
      'geotiff-cells',
      `Of the image's ${formatCount(cells)} cells, ${formatCount(counted.rows)} hold data in at least one band.`,
    );
  }
  return detections;
}

// ---------------------------------------------------------------------------------------------
// Sniff and read

async function open(src: ByteSource): Promise<TiffFile> {
  try {
    return await openTiff(src);
  } catch (e) {
    throw e instanceof TiffFormatError ? parseFailed(e) : e;
  }
}

/** The sniff of the image `wanted` names, or of the image an import reads by default. */
export async function sniffGeoTiff(src: ByteSource, wanted?: number): Promise<SniffResult> {
  const file = await open(src);
  const fallback = defaultImage(file);
  const image = wanted === undefined ? fallback : chosenImage(file, wanted);
  try {
    const plan = await planOf(src, file, image);
    const sample: RawRow[] = [];
    let rows = 0;
    let cy = 0;
    for (; cy < plan.layout.down && sample.length < SAMPLE_ROWS; cy++) {
      const found = await chunkRow(src, plan, cy, null);
      rows += found.length;
      for (const r of found) if (sample.length < SAMPLE_ROWS) sample.push(r);
    }
    const complete = cy >= plan.layout.down;
    return {
      format: 'geotiff',
      options: { format: 'geotiff', geotiff: { image: image.index } },
      detections: detectionsOf(file, image, image.index !== fallback.index, plan.nodata, { rows, complete }),
      header: [headerOf(file, image)],
      sampleRows: sample,
      notes: [],
    };
  } catch (e) {
    throw e instanceof TiffFormatError ? parseFailed(e) : e;
  }
}

async function* read(src: ByteSource, opts: FormatOptions, ctx: ReadContext): AsyncGenerator<RawBatch> {
  if (opts.format !== 'geotiff') {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The GeoTIFF reader was given options for the "${opts.format}" format.`,
      tx`Correct the value passed to the function; this is a defect in the calling code, not in the data.`,
    );
  }
  aborted(ctx.signal);
  const file = await open(src);
  const image = chosenImage(file, opts.geotiff.image);
  let plan: Plan;
  try {
    plan = await planOf(src, file, image);
  } catch (e) {
    throw e instanceof TiffFormatError ? parseFailed(e) : e;
  }
  // Progress counts the strips and tiles read, then the rest of the file at the end.
  let seen = 0;
  const counting: ReadContext = {
    ...ctx,
    onBytes: (n) => {
      seen += n;
      ctx.onBytes(n);
    },
  };
  let batch: RawRow[] = [];
  for (let cy = 0; cy < plan.layout.down; cy++) {
    aborted(ctx.signal);
    let found: RawRow[];
    try {
      found = await chunkRow(src, plan, cy, counting);
    } catch (e) {
      throw e instanceof TiffFormatError ? parseFailed(e) : e;
    }
    for (const row of found) {
      batch.push(row);
      if (batch.length === BATCH_ROWS) {
        yield { rows: batch };
        batch = [];
      }
    }
  }
  if (src.size > seen) ctx.onBytes(src.size - seen);
  if (batch.length > 0) yield { rows: batch };
}

export const geotiffImporter: Importer = {
  formats: ['geotiff'],
  sniff: (src) => sniffGeoTiff(src),
  read,
};
