/**
 * TIFF 6.0 and BigTIFF structure, read from a ByteSource a slice at a time: the header, the chain
 * of image file directories (IFDs), the tags the GeoTIFF reader needs, the images it can read (the
 * full resolution and its overviews), the georeferencing of the GeoTIFF 1.1 tags and the GeoKeys.
 *
 * Nothing here decodes cells (decode.ts does), and nothing is read twice: each directory's tags
 * are read when the directory is, and the large arrays of strip and tile offsets only for the
 * image that is read.
 */
import type { ByteSource } from '@tw/model';

/** A structure the reader cannot follow; the importer turns it into PARSE_FAILED. */
export class TiffFormatError extends Error {}

export const TAG = {
  NewSubfileType: 254,
  SubfileType: 255,
  ImageWidth: 256,
  ImageLength: 257,
  BitsPerSample: 258,
  Compression: 259,
  Photometric: 262,
  FillOrder: 266,
  StripOffsets: 273,
  SamplesPerPixel: 277,
  RowsPerStrip: 278,
  StripByteCounts: 279,
  PlanarConfiguration: 284,
  Predictor: 317,
  TileWidth: 322,
  TileLength: 323,
  TileOffsets: 324,
  TileByteCounts: 325,
  SampleFormat: 339,
  YCbCrSubSampling: 530,
  ModelPixelScale: 33550,
  ModelTiepoint: 33922,
  ModelTransformation: 34264,
  GeoKeyDirectory: 34735,
  GeoDoubleParams: 34736,
  GeoAsciiParams: 34737,
  GdalNodata: 42113,
} as const;

/** Bytes per value of each TIFF field type; types not listed are skipped, as libtiff does. */
const TYPE_SIZE: Readonly<Record<number, number>> = {
  1: 1, // BYTE
  2: 1, // ASCII
  3: 2, // SHORT
  4: 4, // LONG
  5: 8, // RATIONAL
  6: 1, // SBYTE
  7: 1, // UNDEFINED
  8: 2, // SSHORT
  9: 4, // SLONG
  10: 8, // SRATIONAL
  11: 4, // FLOAT
  12: 8, // DOUBLE
  13: 4, // IFD
  16: 8, // LONG8
  17: 8, // SLONG8
  18: 8, // IFD8
};

/** Field types of fractions: RATIONAL, SRATIONAL, FLOAT and DOUBLE. */
const FRACTIONAL: ReadonlySet<number> = new Set([5, 10, 11, 12]);

/** Directories read at most: a longer chain is a multi-page file whose later pages are not read. */
const MAX_IFDS = 256;
/** Entries one directory may hold. */
const MAX_ENTRIES = 4096;
/** Values one tag may give the reader (the offsets of at most this many strips or tiles). */
export const MAX_TAG_VALUES = 1_048_576;

/** Cells and side lengths of the images an import reads (one row per cell at most). */
export const GEOTIFF_MAX_CELLS = 16_777_216;
export const GEOTIFF_MAX_SAMPLES = 67_108_864;
/** A cell's source locator is its row times this plus its column, so neither may reach it. */
export const GEOTIFF_MAX_SIDE = 65_536;

interface Entry {
  tag: number;
  type: number;
  count: number;
  /** The values' bytes when they fit in the entry, else null and `offset` says where they are. */
  inline: Uint8Array | null;
  offset: number;
}

export type SampleKind = 'uint' | 'int' | 'float';

/** One image of the file: its size, its samples and how its cells are cut and compressed. */
export interface TiffImage {
  /** The image's position in TiffFile.images: 0 for the full resolution, then the overviews. */
  index: number;
  width: number;
  height: number;
  samples: number;
  bits: number;
  kind: SampleKind;
  compression: number;
  predictor: number;
  planar: 1 | 2;
  photometric: number | null;
  tiled: boolean;
  /** The width and height of a tile, or the image width and the rows of a strip. */
  chunkWidth: number;
  chunkHeight: number;
  ifd: Ifd;
}

/** Where the cells are: an affine map from raster to model coordinates, or why there is none. */
export type Georeferencing =
  | { kind: 'scale'; tiepoint: readonly [number, number, number, number]; scale: readonly [number, number] }
  | { kind: 'matrix'; matrix: readonly [number, number, number, number, number, number] }
  | { kind: 'control-points'; count: number }
  | { kind: 'invalid'; why: string }
  | { kind: 'none' };

export interface GeoKeys {
  /** GTModelTypeGeoKey: 1 projected, 2 geographic, 3 geocentric. */
  model: number | null;
  /** GTRasterTypeGeoKey: 1 PixelIsArea, 2 PixelIsPoint. */
  raster: number | null;
  geographic: number | null;
  projected: number | null;
  /** The first citation the keys give (PCS, then GCS, then GT), without its separator. */
  citation: string | null;
  /** The directory is present but does not parse; nothing in it is used. */
  damaged: boolean;
}

export interface TiffFile {
  littleEndian: boolean;
  bigTiff: boolean;
  /** The full-resolution image, then the overviews the reader can read, in file order. */
  images: TiffImage[];
  /** Directories that are not listed: masks, other pages, overviews of other samples. */
  others: number;
  georeferencing: Georeferencing;
  keys: GeoKeys | null;
  /** The GDAL_NODATA tag of the full-resolution image, as written. */
  nodata: string | null;
}

function fail(message: string): never {
  throw new TiffFormatError(message);
}

/** Reads unsigned whole numbers of 1, 2, 4 or 8 bytes; 8-byte values must stay below 2^53. */
function uint(view: DataView, at: number, size: number, le: boolean): number {
  switch (size) {
    case 1:
      return view.getUint8(at);
    case 2:
      return view.getUint16(at, le);
    case 4:
      return view.getUint32(at, le);
    default: {
      const v = view.getBigUint64(at, le);
      if (v > BigInt(Number.MAX_SAFE_INTEGER)) fail('an offset or count is larger than 2^53');
      return Number(v);
    }
  }
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** `length` bytes at `at`, or a TiffFormatError when the file ends sooner. */
export async function readAt(src: ByteSource, at: number, length: number): Promise<Uint8Array> {
  if (at < 0 || length < 0 || at + length > src.size) fail(`it ends before byte ${at + length}`);
  const bytes = await src.slice(at, at + length);
  if (bytes.byteLength !== length) fail(`it ends before byte ${at + length}`);
  return bytes;
}

/** One image file directory: its entries by tag, and their values read on demand. */
export class Ifd {
  private constructor(
    private readonly src: ByteSource,
    private readonly le: boolean,
    readonly offset: number,
    private readonly entries: ReadonlyMap<number, Entry>,
    readonly next: number,
  ) {}

  static async read(src: ByteSource, offset: number, le: boolean, big: boolean): Promise<Ifd> {
    const countSize = big ? 8 : 2;
    const entrySize = big ? 20 : 12;
    const valueSize = big ? 8 : 4;
    const head = await readAt(src, offset, countSize);
    const count = uint(viewOf(head), 0, countSize, le);
    if (count === 0) fail(`the directory at byte ${offset} has no entries`);
    if (count > MAX_ENTRIES) fail(`the directory at byte ${offset} has ${count} entries`);
    const block = await readAt(src, offset + countSize, count * entrySize + valueSize);
    const view = viewOf(block);
    const entries = new Map<number, Entry>();
    for (let i = 0; i < count; i++) {
      const at = i * entrySize;
      const tag = view.getUint16(at, le);
      const type = view.getUint16(at + 2, le);
      const size = TYPE_SIZE[type];
      if (size === undefined || entries.has(tag)) continue;
      const n = uint(view, at + 4, valueSize, le);
      const field = at + 4 + valueSize;
      const bytes = n * size;
      entries.set(
        tag,
        bytes <= valueSize
          ? { tag, type, count: n, inline: block.subarray(field, field + bytes), offset: 0 }
          : { tag, type, count: n, inline: null, offset: uint(view, field, valueSize, le) },
      );
    }
    const next = uint(view, count * entrySize, valueSize, le);
    return new Ifd(src, le, offset, entries, next);
  }

  has(tag: number): boolean {
    return this.entries.has(tag);
  }

  count(tag: number): number {
    return this.entries.get(tag)?.count ?? 0;
  }

  private async bytes(e: Entry, values: number): Promise<Uint8Array> {
    const size = TYPE_SIZE[e.type] as number;
    if (e.inline !== null) return e.inline.subarray(0, values * size);
    return readAt(this.src, e.offset, values * size);
  }

  /** The tag's first `limit` values as numbers, or null when the file lacks it. */
  async numbers(tag: number, limit = MAX_TAG_VALUES): Promise<number[] | null> {
    const e = this.entries.get(tag);
    if (e === undefined) return null;
    if (e.type === 2) fail(`tag ${tag} holds text where numbers belong`);
    const n = Math.min(e.count, limit, MAX_TAG_VALUES);
    const size = TYPE_SIZE[e.type] as number;
    const view = viewOf(await this.bytes(e, n));
    const le = this.le;
    const out: number[] = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const at = i * size;
      switch (e.type) {
        case 1:
        case 7:
          out[i] = view.getUint8(at);
          break;
        case 6:
          out[i] = view.getInt8(at);
          break;
        case 3:
          out[i] = view.getUint16(at, le);
          break;
        case 8:
          out[i] = view.getInt16(at, le);
          break;
        case 4:
        case 13:
          out[i] = view.getUint32(at, le);
          break;
        case 9:
          out[i] = view.getInt32(at, le);
          break;
        case 5:
          out[i] = view.getUint32(at, le) / view.getUint32(at + 4, le);
          break;
        case 10:
          out[i] = view.getInt32(at, le) / view.getInt32(at + 4, le);
          break;
        case 11:
          out[i] = view.getFloat32(at, le);
          break;
        case 12:
          out[i] = view.getFloat64(at, le);
          break;
        case 17: {
          const v = view.getBigInt64(at, le);
          if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(-Number.MAX_SAFE_INTEGER)) {
            fail(`tag ${tag} holds a value beyond 2^53`);
          }
          out[i] = Number(v);
          break;
        }
        default:
          out[i] = uint(view, at, 8, le);
      }
    }
    return out;
  }

  /**
   * The tag's first `limit` values, which must be whole numbers (as libtiff, which refuses a
   * structural tag stored as a fraction), or null when the file lacks it.
   */
  async wholes(tag: number, limit = MAX_TAG_VALUES): Promise<number[] | null> {
    const e = this.entries.get(tag);
    if (e !== undefined && FRACTIONAL.has(e.type)) fail(`tag ${tag} holds fractions where whole numbers belong`);
    return this.numbers(tag, limit);
  }

  /** The tag's first value, a whole number, or `fallback` when the file lacks it. */
  async whole(tag: number, fallback: number): Promise<number> {
    const values = await this.wholes(tag, 1);
    return values?.[0] ?? fallback;
  }

  /** The tag's text up to its first NUL, or null when the file lacks it or it is not text. */
  async text(tag: number): Promise<string | null> {
    const e = this.entries.get(tag);
    if (e === undefined || e.type !== 2) return null;
    if (e.count > MAX_TAG_VALUES) fail(`tag ${tag} holds ${e.count} characters`);
    const bytes = await this.bytes(e, e.count);
    const end = bytes.indexOf(0);
    return latin1(end < 0 ? bytes : bytes.subarray(0, end));
  }
}

/** Text of single bytes as written; TIFF text is 7-bit ASCII, and other bytes are kept as Latin-1. */
function latin1(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return s;
}

// ---------------------------------------------------------------------------------------------
// The file

async function header(src: ByteSource): Promise<{ le: boolean; big: boolean; first: number }> {
  if (src.size < 8) fail('it is shorter than a TIFF header');
  const head = await readAt(src, 0, Math.min(16, src.size));
  const view = viewOf(head);
  const order = view.getUint16(0, false);
  if (order !== 0x4949 && order !== 0x4d4d) fail('it does not start with II or MM');
  const le = order === 0x4949;
  const magic = view.getUint16(2, le);
  if (magic === 42) return { le, big: false, first: view.getUint32(4, le) };
  if (magic !== 43) fail(`its version number is ${magic}, not 42 or 43`);
  if (head.length < 16) fail('it is shorter than a BigTIFF header');
  const size = view.getUint16(4, le);
  if (size !== 8 || view.getUint16(6, le) !== 0) fail(`its BigTIFF header gives an offset size of ${size}, not 8`);
  return { le, big: true, first: uint(view, 8, 8, le) };
}

function compressionName(c: number): string {
  switch (c) {
    case 2:
    case 3:
    case 4:
      return 'CCITT fax';
    case 6:
    case 7:
      return 'JPEG';
    case 34712:
      return 'JPEG 2000';
    case 34887:
      return 'LERC';
    case 34925:
      return 'LZMA';
    case 50000:
      return 'Zstandard';
    case 50001:
      return 'WebP';
    case 50002:
      return 'JPEG XL';
    default:
      return `scheme ${c}`;
  }
}

/** Compression schemes the reader decodes: none, LZW, Deflate (both codes) and PackBits. */
export const READABLE_COMPRESSION: ReadonlySet<number> = new Set([1, 5, 8, 32946, 32773]);

export function compressionLabel(c: number): string {
  switch (c) {
    case 1:
      return 'no compression';
    case 5:
      return 'LZW';
    case 8:
    case 32946:
      return 'Deflate';
    case 32773:
      return 'PackBits';
    default:
      return compressionName(c);
  }
}

/** The reason an image of this directory cannot be read, or the image. */
async function imageOf(ifd: Ifd, index: number): Promise<TiffImage | string> {
  const width = await ifd.whole(TAG.ImageWidth, 0);
  const height = await ifd.whole(TAG.ImageLength, 0);
  if (width < 1 || height < 1) return 'the image has no cells';
  const samples = await ifd.whole(TAG.SamplesPerPixel, 1);
  if (samples < 1) return 'the image has no samples per cell';
  const bitsList = (await ifd.wholes(TAG.BitsPerSample, samples)) ?? [1];
  const bits = bitsList[0] ?? 1;
  if (bitsList.some((b) => b !== bits)) return `its samples have different sizes (${bitsList.join(', ')} bits)`;
  const formats = (await ifd.wholes(TAG.SampleFormat, samples)) ?? [1];
  const format = formats[0] ?? 1;
  if (formats.some((f) => f !== format)) return `its samples have different formats (${formats.join(', ')})`;
  let kind: SampleKind;
  if (format === 1 || format === 4) kind = 'uint';
  else if (format === 2) kind = 'int';
  else if (format === 3) kind = 'float';
  else if (format === 5 || format === 6) return 'its samples are complex numbers';
  else return `its sample format is ${format}`;
  const sizes = kind === 'float' ? [32, 64] : kind === 'int' ? [8, 16, 32, 64] : [1, 2, 4, 8, 16, 32, 64];
  if (!sizes.includes(bits)) {
    return kind === 'float' && bits === 16
      ? 'its samples are 16-bit floating-point numbers'
      : `its samples are ${bits}-bit ${kind === 'float' ? 'floating-point numbers' : kind === 'int' ? 'signed whole numbers' : 'whole numbers'}`;
  }
  const compression = await ifd.whole(TAG.Compression, 1);
  const predictor = await ifd.whole(TAG.Predictor, 1);
  const planarValue = await ifd.whole(TAG.PlanarConfiguration, 1);
  if (planarValue !== 1 && planarValue !== 2) return `its planar configuration is ${planarValue}`;
  const photometric = ifd.has(TAG.Photometric) ? await ifd.whole(TAG.Photometric, 1) : null;
  const tiled = ifd.has(TAG.TileWidth) || ifd.has(TAG.TileOffsets);
  let chunkWidth = width;
  let chunkHeight: number;
  if (tiled) {
    chunkWidth = await ifd.whole(TAG.TileWidth, 0);
    chunkHeight = await ifd.whole(TAG.TileLength, 0);
    if (chunkWidth < 1 || chunkHeight < 1) return 'its tiles have no size';
  } else {
    chunkHeight = Math.min(height, await ifd.whole(TAG.RowsPerStrip, 0xffffffff));
    if (chunkHeight < 1) return 'its strips have no rows';
  }
  return {
    index,
    width,
    height,
    samples,
    bits,
    kind,
    compression,
    predictor,
    planar: planarValue,
    photometric,
    tiled,
    chunkWidth,
    chunkHeight,
    ifd,
  };
}

/** Why an image cannot be decoded, as the end of a sentence, or null when it can be. */
export async function unreadable(image: TiffImage): Promise<string | null> {
  if (!READABLE_COMPRESSION.has(image.compression))
    return `it is compressed with ${compressionName(image.compression)}`;
  const p = image.predictor;
  if (p === 2 && (image.kind === 'float' || image.bits < 8)) {
    return `it uses the horizontal predictor on ${image.bits}-bit ${image.kind === 'float' ? 'floating-point ' : ''}samples`;
  }
  if (p === 3 && image.kind !== 'float') return 'it uses the floating-point predictor on whole numbers';
  if (p !== 1 && p !== 2 && p !== 3) return `it uses predictor ${p}`;
  if ((await image.ifd.whole(TAG.FillOrder, 1)) !== 1) return 'its bits are stored in reverse order (FillOrder 2)';
  if (image.photometric === 6) {
    const sub = (await image.ifd.wholes(TAG.YCbCrSubSampling, 2)) ?? [2, 2];
    if (sub[0] !== 1 || sub[1] !== 1) return 'its colours are stored as subsampled YCbCr';
  }
  return null;
}

async function georeferencingOf(ifd: Ifd): Promise<Georeferencing> {
  const matrix = await ifd.numbers(TAG.ModelTransformation, 16);
  if (matrix !== null) {
    if (matrix.length < 16) return { kind: 'invalid', why: 'its model transformation has fewer than 16 values' };
    const m = [matrix[0], matrix[1], matrix[3], matrix[4], matrix[5], matrix[7]] as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    if (!m.every(Number.isFinite))
      return { kind: 'invalid', why: 'its model transformation holds a value that is not a finite number' };
    if (m[0] * m[4] - m[1] * m[3] === 0)
      return { kind: 'invalid', why: 'its model transformation maps every cell to one line' };
    return { kind: 'matrix', matrix: m };
  }
  const ties = await ifd.numbers(TAG.ModelTiepoint);
  const scale = await ifd.numbers(TAG.ModelPixelScale, 3);
  if (ties === null || ties.length < 6) {
    return scale === null ? { kind: 'none' } : { kind: 'invalid', why: 'it gives a pixel scale but no tie point' };
  }
  if (scale === null) {
    const count = Math.floor(ties.length / 6);
    return count > 1
      ? { kind: 'control-points', count }
      : { kind: 'invalid', why: 'it gives a tie point but no pixel scale' };
  }
  const [i = 0, j = 0, , x = 0, y = 0] = ties;
  const [sx = 0, sy = 0] = scale;
  if (![i, j, x, y, sx, sy].every(Number.isFinite))
    return { kind: 'invalid', why: 'its tie point or pixel scale holds a value that is not a finite number' };
  if (sx === 0 || sy === 0) return { kind: 'invalid', why: 'its pixel scale is zero' };
  return { kind: 'scale', tiepoint: [i, j, x, y], scale: [sx, sy] };
}

const KEY = {
  model: 1024,
  raster: 1025,
  citation: 1026,
  geographic: 2048,
  geogCitation: 2049,
  projected: 3072,
  pcsCitation: 3073,
} as const;

async function geoKeysOf(ifd: Ifd): Promise<GeoKeys | null> {
  const dir = await ifd.wholes(TAG.GeoKeyDirectory);
  if (dir === null) return null;
  const damaged: GeoKeys = {
    model: null,
    raster: null,
    geographic: null,
    projected: null,
    citation: null,
    damaged: true,
  };
  const n = dir[3] ?? 0;
  if (dir.length < 4 || dir[0] !== 1 || dir.length < 4 + 4 * n) return damaged;
  const ascii = (await ifd.text(TAG.GeoAsciiParams)) ?? '';
  const shorts = new Map<number, number>();
  const texts = new Map<number, string>();
  for (let k = 0; k < n; k++) {
    const [id = 0, location = 0, count = 0, value = 0] = dir.slice(4 + 4 * k, 8 + 4 * k);
    if (location === 0) shorts.set(id, value);
    else if (location === TAG.GeoAsciiParams) {
      const text = ascii.slice(value, value + count).replace(/\|$/, '');
      texts.set(id, text);
    }
  }
  const citation = texts.get(KEY.pcsCitation) ?? texts.get(KEY.geogCitation) ?? texts.get(KEY.citation) ?? null;
  return {
    model: shorts.get(KEY.model) ?? null,
    raster: shorts.get(KEY.raster) ?? null,
    geographic: shorts.get(KEY.geographic) ?? null,
    projected: shorts.get(KEY.projected) ?? null,
    citation: citation === null || citation.trim() === '' ? null : citation.trim(),
    damaged: false,
  };
}

/** Bit 0 of NewSubfileType (or SubfileType 2) marks an overview, bit 2 a transparency mask. */
async function subfile(ifd: Ifd): Promise<{ reduced: boolean; mask: boolean }> {
  if (ifd.has(TAG.NewSubfileType)) {
    const v = await ifd.whole(TAG.NewSubfileType, 0);
    return { reduced: (v & 1) !== 0, mask: (v & 4) !== 0 };
  }
  return { reduced: (await ifd.whole(TAG.SubfileType, 1)) === 2, mask: false };
}

/** Reads the header and every directory, and lists the images the reader can read. */
export async function openTiff(src: ByteSource): Promise<TiffFile> {
  const { le, big, first } = await header(src);
  const ifds: Ifd[] = [];
  const seen = new Set<number>();
  for (let at = first; at !== 0 && ifds.length < MAX_IFDS;) {
    if (seen.has(at)) fail(`its directories loop back to byte ${at}`);
    seen.add(at);
    const ifd = await Ifd.read(src, at, le, big);
    ifds.push(ifd);
    at = ifd.next;
  }
  const head = ifds[0];
  if (head === undefined) fail('it has no image directory');
  const full = await imageOf(head, 0);
  if (typeof full === 'string') fail(`its first image cannot be read: ${full}`);
  const images: TiffImage[] = [full];
  let others = 0;
  for (const ifd of ifds.slice(1)) {
    const { reduced, mask } = await subfile(ifd);
    const image = reduced && !mask ? await imageOf(ifd, images.length) : null;
    if (
      image === null ||
      typeof image === 'string' ||
      image.samples !== full.samples ||
      image.bits !== full.bits ||
      image.kind !== full.kind ||
      image.width > full.width ||
      image.height > full.height
    ) {
      others++;
      continue;
    }
    images.push(image);
  }
  return {
    littleEndian: le,
    bigTiff: big,
    images,
    others,
    georeferencing: await georeferencingOf(head),
    keys: await geoKeysOf(head),
    nodata: await head.text(TAG.GdalNodata),
  };
}

/** The strip or tile offsets and byte counts of an image, `chunks` of each. */
export async function chunksOf(image: TiffImage, chunks: number): Promise<{ offsets: number[]; counts: number[] }> {
  const what = image.tiled ? 'tile' : 'strip';
  const offsets = await image.ifd.wholes(image.tiled ? TAG.TileOffsets : TAG.StripOffsets, chunks);
  const counts = await image.ifd.wholes(image.tiled ? TAG.TileByteCounts : TAG.StripByteCounts, chunks);
  if (offsets === null) fail(`its image ${image.index} lists no ${what} offsets`);
  if (counts === null) fail(`its image ${image.index} lists no ${what} byte counts`);
  if (offsets.length < chunks || counts.length < chunks) {
    fail(`its image ${image.index} lists ${Math.min(offsets.length, counts.length)} ${what}s, not ${chunks}`);
  }
  return { offsets, counts };
}
