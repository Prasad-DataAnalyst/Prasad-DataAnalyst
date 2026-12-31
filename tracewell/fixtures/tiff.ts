/**
 * A small TIFF and BigTIFF writer for the GeoTIFF readers' tests, independent of both engines'
 * readers: chunky or planar samples in strips or tiles, no compression, LZW (as libtiff encodes
 * it), Deflate or PackBits, the horizontal and floating-point predictors, overviews and any extra
 * tags.
 */
import { deflateSync } from 'node:zlib';

export type TiffSampleKind = 'uint' | 'int' | 'float';

export interface ImageSpec {
  width: number;
  height: number;
  bands?: number;
  kind?: TiffSampleKind;
  bits?: number;
  /** The sample of band `b` (0-based) at row `r`, column `c`. */
  value: (r: number, c: number, b: number) => number | bigint;
  tile?: [number, number];
  rowsPerStrip?: number;
  planar?: 1 | 2;
  compression?: number;
  predictor?: number;
  /** NewSubfileType: 1 for an overview, 4 for a mask. */
  subfile?: number;
  /** Strips or tiles written with no bytes (offset 0, count 0). */
  missing?: number[];
  /** Extra tags: numbers of a TIFF type, or text. */
  tags?: Record<number, { type: number; values: number[] } | string>;
  /** Replaces a chunk's compressed bytes. */
  damage?: (index: number, bytes: Uint8Array) => Uint8Array;
}

export interface FileSpec {
  le?: boolean;
  big?: boolean;
}

const TYPE_SIZE: Record<number, number> = {
  1: 1,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  6: 1,
  7: 1,
  8: 2,
  9: 4,
  10: 8,
  11: 4,
  12: 8,
  16: 8,
};

// ---------------------------------------------------------------------------------------------
// Encoders

export function lzwEncode(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let acc = 0;
  let accBits = 0;
  let width = 9;
  const put = (code: number) => {
    acc = (acc << width) | code;
    accBits += width;
    while (accBits >= 8) {
      out.push((acc >>> (accBits - 8)) & 0xff);
      accBits -= 8;
    }
    acc &= (1 << accBits) - 1;
  };
  let table = new Map<string, number>();
  let next = 258;
  put(256);
  if (data.length === 0) {
    put(257);
    if (accBits > 0) out.push((acc << (8 - accBits)) & 0xff);
    return Uint8Array.from(out);
  }
  let w = data[0] as number;
  let wKey = String(w);
  const grow = () => {
    if (next === 4094) {
      put(256);
      table = new Map();
      next = 258;
      width = 9;
    } else if (next > (1 << width) - 1) width++;
  };
  for (let i = 1; i < data.length; i++) {
    const k = data[i] as number;
    const key = `${wKey},${k}`;
    const found = table.get(key);
    if (found !== undefined) {
      w = found;
      wKey = key;
      continue;
    }
    put(w);
    table.set(key, next++);
    grow();
    w = k;
    wKey = String(k);
  }
  put(w);
  next++;
  grow();
  put(257);
  if (accBits > 0) out.push((acc << (8 - accBits)) & 0xff);
  return Uint8Array.from(out);
}

export function packBitsEncode(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let i = 0;
  while (i < data.length) {
    let run = 1;
    while (i + run < data.length && run < 128 && data[i + run] === data[i]) run++;
    if (run >= 2) {
      out.push((1 - run) & 0xff, data[i] as number);
      i += run;
      continue;
    }
    const start = i;
    while (i < data.length && i - start < 128 && !(i + 1 < data.length && data[i] === data[i + 1])) i++;
    out.push(i - start - 1, ...data.subarray(start, i));
  }
  return Uint8Array.from(out);
}

function compress(compression: number, data: Uint8Array): Uint8Array {
  switch (compression) {
    case 1:
      return data;
    case 5:
      return lzwEncode(data);
    case 8:
    case 32946:
      return new Uint8Array(deflateSync(data));
    case 32773:
      return packBitsEncode(data);
    default:
      // Any other scheme: the bytes as they are, which the reader must refuse before decoding.
      return data;
  }
}

// ---------------------------------------------------------------------------------------------
// Chunks

function putSample(
  view: DataView,
  at: number,
  kind: TiffSampleKind,
  bits: number,
  v: number | bigint,
  le: boolean,
): void {
  if (kind === 'float') {
    if (bits === 32) view.setFloat32(at, Number(v), le);
    else view.setFloat64(at, Number(v), le);
    return;
  }
  switch (bits) {
    case 8:
      view.setUint8(at, Number(BigInt.asUintN(8, BigInt(v))));
      break;
    case 16:
      view.setUint16(at, Number(BigInt.asUintN(16, BigInt(v))), le);
      break;
    case 32:
      view.setUint32(at, Number(BigInt.asUintN(32, BigInt(v))), le);
      break;
    default:
      view.setBigUint64(at, BigInt.asUintN(64, BigInt(v)), le);
  }
}

function encodePredictor(
  predictor: number,
  buf: Uint8Array,
  rowBytes: number,
  stride: number,
  bits: number,
  le: boolean,
): void {
  const bytes = bits / 8;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let row = 0; row + rowBytes <= buf.length; row += rowBytes) {
    if (predictor === 2) {
      const n = rowBytes / bytes;
      for (let k = n - 1; k >= stride; k--) {
        const at = row + k * bytes;
        const before = at - stride * bytes;
        if (bytes === 1) buf[at] = ((buf[at] as number) - (buf[before] as number)) & 0xff;
        else if (bytes === 2) view.setUint16(at, (view.getUint16(at, le) - view.getUint16(before, le)) & 0xffff, le);
        else if (bytes === 4) view.setUint32(at, (view.getUint32(at, le) - view.getUint32(before, le)) >>> 0, le);
        else view.setBigUint64(at, BigInt.asUintN(64, view.getBigUint64(at, le) - view.getBigUint64(before, le)), le);
      }
    } else if (predictor === 3) {
      // Shuffle each sample's big-endian bytes into planes, then difference the bytes.
      const count = rowBytes / bytes;
      const tmp = new Uint8Array(rowBytes);
      for (let k = 0; k < count; k++) {
        for (let b = 0; b < bytes; b++) {
          const byte = le ? buf[row + k * bytes + (bytes - 1 - b)] : buf[row + k * bytes + b];
          tmp[b * count + k] = byte as number;
        }
      }
      for (let i = rowBytes - 1; i >= stride; i--) tmp[i] = ((tmp[i] as number) - (tmp[i - stride] as number)) & 0xff;
      buf.set(tmp, row);
    }
  }
}

interface Encoded {
  chunks: (Uint8Array | null)[];
  tiled: boolean;
  chunkWidth: number;
  chunkHeight: number;
}

function encodeImage(s: ImageSpec, le: boolean): Encoded {
  const bands = s.bands ?? 1;
  const kind = s.kind ?? 'uint';
  const bits = s.bits ?? 8;
  const planar = s.planar ?? 1;
  const tiled = s.tile !== undefined;
  const chunkWidth = s.tile?.[0] ?? s.width;
  const chunkHeight = s.tile?.[1] ?? Math.min(s.height, s.rowsPerStrip ?? s.height);
  const across = Math.ceil(s.width / chunkWidth);
  const down = Math.ceil(s.height / chunkHeight);
  const planes = planar === 2 ? bands : 1;
  const perChunk = planar === 2 ? 1 : bands;
  const rowBytes = Math.ceil((chunkWidth * perChunk * bits) / 8);
  const chunks: (Uint8Array | null)[] = [];
  for (let p = 0; p < planes; p++) {
    for (let cy = 0; cy < down; cy++) {
      for (let cx = 0; cx < across; cx++) {
        const index = chunks.length;
        if (s.missing?.includes(index) === true) {
          chunks.push(null);
          continue;
        }
        const rows = tiled ? chunkHeight : Math.min(chunkHeight, s.height - cy * chunkHeight);
        const buf = new Uint8Array(rows * rowBytes);
        const view = new DataView(buf.buffer);
        for (let rr = 0; rr < rows; rr++) {
          for (let cc = 0; cc < chunkWidth; cc++) {
            const r = cy * chunkHeight + rr;
            const c = cx * chunkWidth + cc;
            for (let k = 0; k < perChunk; k++) {
              const b = planar === 2 ? p : k;
              // Cells past the image's edge (in edge tiles) hold zero.
              const v = r < s.height && c < s.width ? s.value(r, c, b) : 0;
              const sample = cc * perChunk + k;
              if (bits < 8) {
                const bit = rr * rowBytes * 8 + sample * bits;
                buf[bit >>> 3] =
                  (buf[bit >>> 3] as number) | ((Number(v) & ((1 << bits) - 1)) << (8 - bits - (bit & 7)));
              } else putSample(view, rr * rowBytes + sample * (bits / 8), kind, bits, v, le);
            }
          }
        }
        encodePredictor(s.predictor ?? 1, buf, rowBytes, perChunk, bits, le);
        const packed = compress(s.compression ?? 1, buf);
        chunks.push(s.damage === undefined ? packed : s.damage(index, packed));
      }
    }
  }
  return { chunks, tiled, chunkWidth, chunkHeight };
}

// ---------------------------------------------------------------------------------------------
// The file

class Bytes {
  private parts: Uint8Array[] = [];
  size = 0;
  push(b: Uint8Array): number {
    const at = this.size;
    this.parts.push(b);
    this.size += b.length;
    return at;
  }
  align(): void {
    if (this.size % 2 === 1) this.push(new Uint8Array(1));
  }
  join(): Uint8Array {
    const out = new Uint8Array(this.size);
    let at = 0;
    for (const p of this.parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }
}

function tagBytes(type: number, values: number[], le: boolean): Uint8Array {
  const size = TYPE_SIZE[type] as number;
  const out = new Uint8Array(values.length * size);
  const view = new DataView(out.buffer);
  values.forEach((v, i) => {
    const at = i * size;
    switch (type) {
      case 1:
      case 7:
        view.setUint8(at, v);
        break;
      case 3:
        view.setUint16(at, v, le);
        break;
      case 8:
        view.setInt16(at, v, le);
        break;
      case 4:
        view.setUint32(at, v, le);
        break;
      case 9:
        view.setInt32(at, v, le);
        break;
      case 11:
        view.setFloat32(at, v, le);
        break;
      case 12:
        view.setFloat64(at, v, le);
        break;
      case 16:
        view.setBigUint64(at, BigInt(v), le);
        break;
      default:
        throw new Error(`type ${type}`);
    }
  });
  return out;
}

/** Writes the images as one TIFF: the first is the full resolution, the rest follow in order. */
export function writeTiff(images: ImageSpec[], f: FileSpec = {}): Uint8Array {
  const le = f.le ?? true;
  const big = f.big ?? false;
  const out = new Bytes();
  const head = new Uint8Array(big ? 16 : 8);
  const hv = new DataView(head.buffer);
  hv.setUint16(0, le ? 0x4949 : 0x4d4d, false);
  hv.setUint16(2, big ? 43 : 42, le);
  if (big) {
    hv.setUint16(4, 8, le);
    hv.setUint16(6, 0, le);
  }
  out.push(head);
  const encoded = images.map((s) => encodeImage(s, le));
  const placed = encoded.map((e) =>
    e.chunks.map((c) => (c === null ? { at: 0, n: 0 } : { at: out.push(c), n: c.length })),
  );
  const offsetType = big ? 16 : 4;
  let patch: { buf: DataView; at: number } | null = null;
  images.forEach((s, i) => {
    const e = encoded[i] as Encoded;
    const bands = s.bands ?? 1;
    const tags = new Map<number, { type: number; values: number[] } | string>();
    tags.set(254, { type: 4, values: [s.subfile ?? 0] });
    tags.set(256, { type: 4, values: [s.width] });
    tags.set(257, { type: 4, values: [s.height] });
    tags.set(258, { type: 3, values: Array.from({ length: bands }, () => s.bits ?? 8) });
    tags.set(259, { type: 3, values: [s.compression ?? 1] });
    tags.set(262, { type: 3, values: [1] });
    tags.set(277, { type: 3, values: [bands] });
    tags.set(284, { type: 3, values: [s.planar ?? 1] });
    if ((s.predictor ?? 1) !== 1) tags.set(317, { type: 3, values: [s.predictor ?? 1] });
    const kind = s.kind ?? 'uint';
    tags.set(339, {
      type: 3,
      values: Array.from({ length: bands }, () => (kind === 'float' ? 3 : kind === 'int' ? 2 : 1)),
    });
    const offsets = (placed[i] as { at: number; n: number }[]).map((p) => p.at);
    const counts = (placed[i] as { at: number; n: number }[]).map((p) => p.n);
    if (e.tiled) {
      tags.set(322, { type: 4, values: [e.chunkWidth] });
      tags.set(323, { type: 4, values: [e.chunkHeight] });
      tags.set(324, { type: offsetType, values: offsets });
      tags.set(325, { type: offsetType, values: counts });
    } else {
      tags.set(273, { type: offsetType, values: offsets });
      tags.set(278, { type: 4, values: [e.chunkHeight] });
      tags.set(279, { type: offsetType, values: counts });
    }
    for (const [tag, v] of Object.entries(s.tags ?? {})) tags.set(Number(tag), v);
    const sorted = [...tags.entries()].sort((a, b) => a[0] - b[0]);
    out.align();
    const ifdAt = out.size;
    if (patch !== null) {
      if (big) patch.buf.setBigUint64(patch.at, BigInt(ifdAt), le);
      else patch.buf.setUint32(patch.at, ifdAt, le);
    } else if (big) hv.setBigUint64(8, BigInt(ifdAt), le);
    else hv.setUint32(4, ifdAt, le);
    const countSize = big ? 8 : 2;
    const entrySize = big ? 20 : 12;
    const valueSize = big ? 8 : 4;
    const block = new Uint8Array(countSize + sorted.length * entrySize + valueSize);
    const bv = new DataView(block.buffer);
    if (big) bv.setBigUint64(0, BigInt(sorted.length), le);
    else bv.setUint16(0, sorted.length, le);
    let valuesAt = ifdAt + block.length;
    const extra: Uint8Array[] = [];
    sorted.forEach(([tag, v], k) => {
      const at = countSize + k * entrySize;
      const type = typeof v === 'string' ? 2 : v.type;
      const bytes =
        typeof v === 'string'
          ? Uint8Array.from([...v].map((ch) => ch.charCodeAt(0)).concat(0))
          : tagBytes(v.type, v.values, le);
      const count = typeof v === 'string' ? bytes.length : v.values.length;
      bv.setUint16(at, tag, le);
      bv.setUint16(at + 2, type, le);
      if (big) bv.setBigUint64(at + 4, BigInt(count), le);
      else bv.setUint32(at + 4, count, le);
      const field = at + 4 + valueSize;
      if (bytes.length <= valueSize) block.set(bytes, field);
      else {
        if (big) bv.setBigUint64(field, BigInt(valuesAt), le);
        else bv.setUint32(field, valuesAt, le);
        const padded = bytes.length % 2 === 1 ? Uint8Array.from([...bytes, 0]) : bytes;
        extra.push(padded);
        valuesAt += padded.length;
      }
    });
    out.push(block);
    for (const x of extra) out.push(x);
    patch = { buf: bv, at: countSize + sorted.length * entrySize };
  });
  return out.join();
}

/** The GeoKey directory and ASCII parameters for a model type, raster type and EPSG code. */
export function geoKeys(o: {
  model?: number;
  raster?: number;
  geographic?: number;
  projected?: number;
  citation?: string;
}): Record<number, { type: number; values: number[] } | string> {
  const keys: [number, number, number, number][] = [];
  let ascii = '';
  if (o.model !== undefined) keys.push([1024, 0, 1, o.model]);
  if (o.raster !== undefined) keys.push([1025, 0, 1, o.raster]);
  if (o.citation !== undefined) {
    keys.push([1026, 34737, o.citation.length + 1, ascii.length]);
    ascii += `${o.citation}|`;
  }
  if (o.geographic !== undefined) keys.push([2048, 0, 1, o.geographic]);
  if (o.projected !== undefined) keys.push([3072, 0, 1, o.projected]);
  const tags: Record<number, { type: number; values: number[] } | string> = {
    34735: { type: 3, values: [1, 1, 0, keys.length, ...keys.flat()] },
  };
  if (ascii !== '') tags[34737] = ascii;
  return tags;
}

/** ModelPixelScale and ModelTiepoint tags: raster point (i, j) at model (x, y), cells sx by sy. */
export function tiePoint(
  i: number,
  j: number,
  x: number,
  y: number,
  sx: number,
  sy: number,
): Record<number, { type: number; values: number[] }> {
  return {
    33550: { type: 12, values: [sx, sy, 0] },
    33922: { type: 12, values: [i, j, 0, x, y, 0] },
  };
}
