/**
 * Reads a PDF the way the export read-back needs: the cross-reference table, every object it
 * lists, the page tree, each page's fonts and the text its content stream draws. A separate code
 * path from the writer, it handles what the report holds, PDF 1.7 with a classic cross-reference
 * table, uncompressed streams and literal or hexadecimal strings, and refuses anything else.
 */
import { winAnsiChar } from './fonts';

export class PdfFormatError extends Error {}

type PdfValue =
  | null
  | boolean
  | number
  | string
  | { name: string }
  | { ref: number }
  | { bytes: number[] }
  | PdfValue[]
  | Map<string, PdfValue>;

interface PdfObject {
  value: PdfValue;
  stream?: string;
}

export interface PdfReadText {
  /** The standard font, as the page's font resource names it: Helvetica, Helvetica-Bold, Courier. */
  font: string;
  size: number;
  /** The text's position in thousandths of a point. */
  x: number;
  y: number;
  text: string;
}

export interface PdfReadPage {
  /** In thousandths of a point. */
  mediaBox: number[];
  texts: PdfReadText[];
  /** Each font resource the page names: its base font and encoding. */
  fonts: Record<string, { baseFont: string; encoding: string }>;
}

export interface PdfRead {
  version: string;
  pages: PdfReadPage[];
  /** The document information, decoded. */
  info: Record<string, string>;
}

const WHITE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIMITERS = new Set(['(', ')', '<', '>', '[', ']', '{', '}', '/', '%']);

class Lexer {
  pos: number;
  constructor(
    readonly s: string,
    pos = 0,
  ) {
    this.pos = pos;
  }

  skip(): void {
    for (;;) {
      while (this.pos < this.s.length && WHITE.has(this.s.charCodeAt(this.pos))) this.pos++;
      if (this.s[this.pos] !== '%') return;
      while (this.pos < this.s.length && this.s[this.pos] !== '\n' && this.s[this.pos] !== '\r') this.pos++;
    }
  }

  /** A run of regular characters: a number, keyword or operator. */
  word(): string {
    this.skip();
    const start = this.pos;
    while (
      this.pos < this.s.length &&
      !WHITE.has(this.s.charCodeAt(this.pos)) &&
      !DELIMITERS.has(this.s[this.pos] as string)
    )
      this.pos++;
    return this.s.slice(start, this.pos);
  }

  expect(word: string): void {
    const got = this.word();
    if (got !== word) throw new PdfFormatError(`Expected "${word}" at byte ${this.pos}, found "${got.slice(0, 20)}".`);
  }

  value(): PdfValue {
    this.skip();
    const c = this.s[this.pos];
    if (c === undefined) throw new PdfFormatError('The file ends inside an object.');
    if (c === '/') {
      this.pos++;
      let name = '';
      while (
        this.pos < this.s.length &&
        !WHITE.has(this.s.charCodeAt(this.pos)) &&
        !DELIMITERS.has(this.s[this.pos] as string)
      ) {
        if (this.s[this.pos] === '#') {
          name += String.fromCharCode(parseInt(this.s.slice(this.pos + 1, this.pos + 3), 16));
          this.pos += 3;
        } else name += this.s[this.pos++];
      }
      return { name };
    }
    if (c === '<' && this.s[this.pos + 1] === '<') {
      this.pos += 2;
      const dict = new Map<string, PdfValue>();
      for (;;) {
        this.skip();
        if (this.s.startsWith('>>', this.pos)) {
          this.pos += 2;
          return dict;
        }
        const key = this.value();
        if (typeof key !== 'object' || key === null || !('name' in key))
          throw new PdfFormatError(`A dictionary key at byte ${this.pos} is not a name.`);
        dict.set(key.name, this.value());
      }
    }
    if (c === '<') {
      const end = this.s.indexOf('>', this.pos);
      if (end < 0) throw new PdfFormatError('A hexadecimal string has no end.');
      const hex = this.s.slice(this.pos + 1, end).replace(/\s+/g, '');
      this.pos = end + 1;
      const bytes: number[] = [];
      for (let i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2).padEnd(2, '0'), 16));
      return { bytes };
    }
    if (c === '(') return { bytes: this.literal() };
    if (c === '[') {
      this.pos++;
      const items: PdfValue[] = [];
      for (;;) {
        this.skip();
        if (this.s[this.pos] === ']') {
          this.pos++;
          return items;
        }
        items.push(this.value());
      }
    }
    const w = this.word();
    if (w === 'true' || w === 'false') return w === 'true';
    if (w === 'null') return null;
    if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(w))
      throw new PdfFormatError(`Unexpected "${w.slice(0, 20)}" at byte ${this.pos}.`);
    // An object number, generation and R make a reference.
    if (/^\d+$/.test(w)) {
      const back = this.pos;
      const gen = this.word();
      if (/^\d+$/.test(gen) && this.word() === 'R') return { ref: Number(w) };
      this.pos = back;
    }
    return Number(w);
  }

  literal(): number[] {
    this.pos++;
    const bytes: number[] = [];
    let depth = 0;
    for (;;) {
      const c = this.s[this.pos++];
      if (c === undefined) throw new PdfFormatError('A string has no end.');
      if (c === ')' && depth === 0) return bytes;
      if (c === '(') depth++;
      if (c === ')') depth--;
      if (c !== '\\') {
        bytes.push(c.charCodeAt(0));
        continue;
      }
      const e = this.s[this.pos++];
      const simple: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
      if (e !== undefined && e in simple) bytes.push(simple[e] as number);
      else if (e !== undefined && /[0-7]/.test(e)) {
        let oct = e;
        while (oct.length < 3 && /[0-7]/.test(this.s[this.pos] ?? '')) oct += this.s[this.pos++];
        bytes.push(parseInt(oct, 8) & 0xff);
      } else if (e === '\r') {
        if (this.s[this.pos] === '\n') this.pos++;
      } else if (e !== '\n' && e !== undefined) bytes.push(e.charCodeAt(0));
    }
  }
}

function isName(v: PdfValue | undefined, name: string): boolean {
  return typeof v === 'object' && v !== null && 'name' in v && v.name === name;
}

function dict(v: PdfValue | undefined, what: string): Map<string, PdfValue> {
  if (!(v instanceof Map)) throw new PdfFormatError(`${what} is not a dictionary.`);
  return v;
}

/** A string's text: UTF-16BE after a byte-order mark where `utf16` allows it, else WinAnsiEncoding. */
function decodeText(v: PdfValue | undefined, utf16: boolean): string {
  if (typeof v !== 'object' || v === null || !('bytes' in v)) return '';
  const b = v.bytes;
  if (utf16 && b[0] === 0xfe && b[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < b.length; i += 2)
      out += String.fromCharCode(((b[i] as number) << 8) | (b[i + 1] as number));
    return out;
  }
  return b.map((x) => winAnsiChar(x) ?? '?').join('');
}

export function readPdf(bytes: Uint8Array): PdfRead {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const version = /^%PDF-(\d\.\d)/.exec(s)?.[1];
  if (version === undefined) throw new PdfFormatError('The file does not start with a PDF header.');
  const tail = s.lastIndexOf('startxref');
  if (tail < 0 || !/%%EOF\s*$/.test(s.slice(tail))) throw new PdfFormatError('The file has no startxref and %%EOF.');
  const lex = new Lexer(s, tail + 'startxref'.length);
  const xrefAt = Number(lex.word());
  if (!Number.isInteger(xrefAt) || !s.startsWith('xref', xrefAt))
    throw new PdfFormatError('startxref does not point at a cross-reference table.');
  lex.pos = xrefAt + 4;
  const first = Number(lex.word());
  const count = Number(lex.word());
  if (first !== 0 || !Number.isInteger(count) || count < 1)
    throw new PdfFormatError('The cross-reference table is not one section starting at object 0.');
  lex.skip();
  const offsets = new Map<number, number>();
  for (let n = 0; n < count; n++) {
    const entry = s.slice(lex.pos, lex.pos + 20);
    const m = /^(\d{10}) (\d{5}) ([nf])(?: \n|\r\n| \r)$/.exec(entry);
    if (m === null) throw new PdfFormatError(`Cross-reference entry ${n} is malformed.`);
    if (m[3] === 'n') offsets.set(n, Number(m[1]));
    lex.pos += 20;
  }
  lex.expect('trailer');
  const trailer = dict(lex.value(), 'The trailer');

  const objects = new Map<number, PdfObject>();
  const object = (n: number): PdfObject => {
    const known = objects.get(n);
    if (known !== undefined) return known;
    const at = offsets.get(n);
    if (at === undefined) throw new PdfFormatError(`Object ${n} is not in the cross-reference table.`);
    const o = new Lexer(s, at);
    if (o.word() !== String(n) || o.word() !== '0' || o.word() !== 'obj')
      throw new PdfFormatError(`Object ${n} is not where the cross-reference table puts it.`);
    const value = o.value();
    const read: PdfObject = { value };
    const next = new Lexer(s, o.pos);
    if (next.word() === 'stream') {
      let start = next.pos;
      if (s[start] === '\r') start++;
      if (s[start] !== '\n') throw new PdfFormatError(`The stream of object ${n} does not start on a new line.`);
      start++;
      const length = dict(value, `Object ${n}`).get('Length');
      if (typeof length !== 'number') throw new PdfFormatError(`The stream of object ${n} has no direct length.`);
      read.stream = s.slice(start, start + length);
      const after = new Lexer(s, start + length);
      after.expect('endstream');
    }
    objects.set(n, read);
    return read;
  };
  const resolve = (v: PdfValue | undefined): PdfValue | undefined =>
    typeof v === 'object' && v !== null && 'ref' in v ? object(v.ref).value : v;
  // Every object the table lists must be where it says.
  for (const n of offsets.keys()) object(n);

  const info: Record<string, string> = {};
  const infoDict = resolve(trailer.get('Info'));
  if (infoDict instanceof Map) for (const [k, v] of infoDict) info[k] = decodeText(v, true);

  const catalog = dict(resolve(trailer.get('Root')), 'The catalog');
  if (!isName(catalog.get('Type'), 'Catalog')) throw new PdfFormatError('The root object is not a catalog.');
  const pages: PdfReadPage[] = [];
  const walk = (node: Map<string, PdfValue>, depth: number) => {
    if (depth > 32) throw new PdfFormatError('The page tree is too deep.');
    if (isName(node.get('Type'), 'Pages')) {
      const kids = resolve(node.get('Kids'));
      if (!Array.isArray(kids)) throw new PdfFormatError('A page tree node has no kids.');
      for (const k of kids) walk(dict(resolve(k), 'A page'), depth + 1);
      return;
    }
    if (!isName(node.get('Type'), 'Page')) throw new PdfFormatError('A page tree leaf is not a page.');
    const box = resolve(node.get('MediaBox'));
    const mediaBox = Array.isArray(box) ? box.map((n) => Math.round(Number(n) * 1000)) : [];
    const resources = dict(resolve(node.get('Resources')), 'A page’s resources');
    const fontDict = dict(resolve(resources.get('Font')), 'A page’s fonts');
    const fonts: PdfReadPage['fonts'] = {};
    for (const [name, ref] of fontDict) {
      const f = dict(resolve(ref), `Font ${name}`);
      const base = f.get('BaseFont');
      const enc = f.get('Encoding');
      fonts[name] = {
        baseFont: typeof base === 'object' && base !== null && 'name' in base ? base.name : '',
        encoding: typeof enc === 'object' && enc !== null && 'name' in enc ? enc.name : '',
      };
    }
    const contents = node.get('Contents');
    const ref = typeof contents === 'object' && contents !== null && 'ref' in contents ? contents.ref : -1;
    const stream = object(ref).stream;
    if (stream === undefined) throw new PdfFormatError('A page’s contents are not a stream.');
    pages.push({ mediaBox, texts: pageText(stream, fonts), fonts });
  };
  walk(dict(resolve(catalog.get('Pages')), 'The page tree'), 0);
  const declared = dict(resolve(catalog.get('Pages')), 'The page tree').get('Count');
  if (declared !== pages.length)
    throw new PdfFormatError(`The page tree counts ${String(declared)} pages but holds ${pages.length}.`);
  return { version, pages, info };
}

/** The text a content stream shows, in the order it shows it, with font, size and position. */
function pageText(stream: string, fonts: PdfReadPage['fonts']): PdfReadText[] {
  const lex = new Lexer(stream);
  const out: PdfReadText[] = [];
  const operands: PdfValue[] = [];
  let font = '';
  let size = 0;
  let x = 0;
  let y = 0;
  for (;;) {
    lex.skip();
    if (lex.pos >= stream.length) return out;
    const c = stream[lex.pos] as string;
    if (c === '/' || c === '(' || c === '<' || c === '[' || /[\d+.-]/.test(c)) {
      operands.push(lex.value());
      continue;
    }
    const op = lex.word();
    if (op === '') throw new PdfFormatError(`Unexpected "${c}" in a content stream.`);
    if (op === 'BT') {
      x = 0;
      y = 0;
    } else if (op === 'Tf') {
      const [name, s] = operands.slice(-2);
      font = typeof name === 'object' && name !== null && 'name' in name ? (fonts[name.name]?.baseFont ?? '') : '';
      size = typeof s === 'number' ? s : 0;
    } else if (op === 'Td') {
      const [tx, ty] = operands.slice(-2);
      x += Math.round(Number(tx) * 1000);
      y += Math.round(Number(ty) * 1000);
    } else if (op === 'Tj') {
      out.push({ font, size, x, y, text: decodeText(operands.at(-1), false) });
    }
    operands.length = 0;
  }
}
