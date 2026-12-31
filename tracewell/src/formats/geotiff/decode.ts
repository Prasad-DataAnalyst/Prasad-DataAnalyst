/**
 * Cell data of a TIFF strip or tile: decompression (none, LZW, Deflate, PackBits), the
 * horizontal and floating-point predictors, and the samples read back as numbers.
 *
 * Each decoder gives exactly the bytes the chunk's cells need, its first `size` bytes, and stops
 * there, so a chunk that claims to expand further costs no more; a chunk that ends sooner, or does
 * not decode, gives null and the reader refuses the file.
 */
import { inflateZlibPrefix } from '@tw/io';

const CLEAR = 256;
const EOI = 257;
const FIRST = 258;
const TABLE = 4096;

/**
 * TIFF LZW (TIFF 6.0 section 13): codes of 9 to 12 bits, most significant bit first, a Clear code
 * that resets the table and the width growing one code early, as libtiff writes and reads it. A
 * full table takes no more entries until the next Clear.
 */
export function lzwDecode(input: Uint8Array, size: number): Uint8Array | null {
  const out = new Uint8Array(size);
  const prefix = new Int16Array(TABLE);
  const suffix = new Uint8Array(TABLE);
  const first = new Uint8Array(TABLE);
  const length = new Uint16Array(TABLE);
  for (let i = 0; i < 256; i++) {
    prefix[i] = -1;
    suffix[i] = i;
    first[i] = i;
    length[i] = 1;
  }
  const bits = input.length * 8;
  let next = FIRST;
  let width = 9;
  let prev = -1;
  let written = 0;
  let at = 0;
  while (written < size && at + width <= bits) {
    const byte = at >>> 3;
    const word = ((input[byte] ?? 0) << 16) | ((input[byte + 1] ?? 0) << 8) | (input[byte + 2] ?? 0);
    const code = (word >>> (24 - (at & 7) - width)) & ((1 << width) - 1);
    at += width;
    if (code === EOI) break;
    if (code === CLEAR) {
      next = FIRST;
      width = 9;
      prev = -1;
      continue;
    }
    if (prev === -1) {
      if (code > 255) return null;
      out[written++] = code;
      prev = code;
      continue;
    }
    if (code > next || (code === next && next === TABLE)) return null;
    if (next < TABLE) {
      prefix[next] = prev;
      suffix[next] = code === next ? (first[prev] as number) : (first[code] as number);
      first[next] = first[prev] as number;
      length[next] = (length[prev] as number) + 1;
      next++;
    }
    // The code's string, written from its last byte back, cut at `size`.
    let k = code;
    let end = written + (length[code] as number);
    for (; end > size; end--) k = prefix[k] as number;
    for (let p = end - 1; p >= written; p--) {
      out[p] = suffix[k] as number;
      k = prefix[k] as number;
    }
    written = end;
    prev = code;
    if (next >= (1 << width) - 1 && width < 12) width++;
  }
  return written === size ? out : null;
}

/** PackBits (TIFF 6.0 section 9): literal runs and repeated bytes; -128 is a no-op. */
export function packBitsDecode(input: Uint8Array, size: number): Uint8Array | null {
  const out = new Uint8Array(size);
  let i = 0;
  let o = 0;
  while (o < size && i < input.length) {
    const n = ((input[i++] as number) << 24) >> 24;
    if (n >= 0) {
      const take = Math.min(n + 1, size - o);
      if (i + take > input.length) return null;
      out.set(input.subarray(i, i + take), o);
      o += take;
      i += n + 1;
    } else if (n !== -128) {
      if (i >= input.length) return null;
      const take = Math.min(1 - n, size - o);
      out.fill(input[i++] as number, o, o + take);
      o += take;
    }
  }
  return o === size ? out : null;
}

/** The first `size` bytes of a chunk's cells, or null when its data is damaged or too short. */
export function decompress(compression: number, raw: Uint8Array, size: number): Uint8Array | null {
  switch (compression) {
    case 1:
      return raw.length >= size ? raw.slice(0, size) : null;
    case 5:
      return lzwDecode(raw, size);
    case 8:
    case 32946: {
      const r = inflateZlibPrefix(raw, size);
      return r.kind === 'ok' ? r.data : null;
    }
    case 32773:
      return packBitsDecode(raw, size);
    default:
      return null;
  }
}

/**
 * Undoes the horizontal predictor (2) in place: each sample of a row is the sum of itself and the
 * sample `stride` before it, modulo its size, in the file's byte order.
 */
function horizontal(buf: Uint8Array, rowBytes: number, stride: number, bytes: number, le: boolean): void {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let row = 0; row + rowBytes <= buf.length; row += rowBytes) {
    const n = Math.floor(rowBytes / bytes);
    for (let k = stride; k < n; k++) {
      const at = row + k * bytes;
      const before = at - stride * bytes;
      switch (bytes) {
        case 1:
          buf[at] = ((buf[at] as number) + (buf[before] as number)) & 0xff;
          break;
        case 2:
          view.setUint16(at, (view.getUint16(at, le) + view.getUint16(before, le)) & 0xffff, le);
          break;
        case 4:
          view.setUint32(at, (view.getUint32(at, le) + view.getUint32(before, le)) >>> 0, le);
          break;
        default: {
          // 64 bits as two halves, the carry moving from the low half to the high.
          const lo = le ? 0 : 4;
          const hi = le ? 4 : 0;
          const a = view.getUint32(at + lo, le);
          const sum = a + view.getUint32(before + lo, le);
          const carry = sum > 0xffffffff ? 1 : 0;
          view.setUint32(at + lo, sum >>> 0, le);
          view.setUint32(at + hi, (view.getUint32(at + hi, le) + view.getUint32(before + hi, le) + carry) >>> 0, le);
        }
      }
    }
  }
}

/**
 * Undoes the floating-point predictor (3, Adobe Photoshop TIFF technical note 3) in place: the
 * bytes of a row are summed `stride` bytes apart, then unshuffled from planes of the most
 * significant byte first. The samples come out big-endian whatever the file's byte order.
 */
function floatingPoint(buf: Uint8Array, rowBytes: number, stride: number, bytes: number): void {
  const tmp = new Uint8Array(rowBytes);
  const count = Math.floor(rowBytes / bytes);
  for (let row = 0; row + rowBytes <= buf.length; row += rowBytes) {
    for (let i = row + stride; i < row + rowBytes; i++)
      buf[i] = ((buf[i] as number) + (buf[i - stride] as number)) & 0xff;
    tmp.set(buf.subarray(row, row + rowBytes));
    for (let k = 0; k < count; k++) {
      for (let b = 0; b < bytes; b++) buf[row + k * bytes + b] = tmp[b * count + k] as number;
    }
  }
}

export function undoPredictor(
  predictor: number,
  buf: Uint8Array,
  rowBytes: number,
  stride: number,
  bits: number,
  le: boolean,
): void {
  if (predictor === 2) horizontal(buf, rowBytes, stride, bits / 8, le);
  else if (predictor === 3) floatingPoint(buf, rowBytes, stride, bits / 8);
}

const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER);
const SAFE_MIN = -SAFE_MAX;

/** A sample as a number, or as its exact digits when a 64-bit whole number passes 2^53. */
export type Sample = number | string;

/**
 * A reader of samples from decoded chunks: `at` is the sample's bit offset for samples of fewer
 * than 8 bits, else its byte offset. Floating-point samples after predictor 3 are big-endian.
 */
export function sampleReader(
  kind: 'uint' | 'int' | 'float',
  bits: number,
  le: boolean,
): (view: DataView, at: number) => Sample {
  if (bits < 8) {
    const mask = (1 << bits) - 1;
    return (view, at) => (view.getUint8(at >>> 3) >>> (8 - bits - (at & 7))) & mask;
  }
  if (kind === 'float') {
    return bits === 32 ? (view, at) => view.getFloat32(at, le) : (view, at) => view.getFloat64(at, le);
  }
  const signed = kind === 'int';
  switch (bits) {
    case 8:
      return signed ? (view, at) => view.getInt8(at) : (view, at) => view.getUint8(at);
    case 16:
      return signed ? (view, at) => view.getInt16(at, le) : (view, at) => view.getUint16(at, le);
    case 32:
      return signed ? (view, at) => view.getInt32(at, le) : (view, at) => view.getUint32(at, le);
    default:
      return (view, at) => {
        const v = signed ? view.getBigInt64(at, le) : view.getBigUint64(at, le);
        return v <= SAFE_MAX && v >= SAFE_MIN ? Number(v) : v.toString();
      };
  }
}
