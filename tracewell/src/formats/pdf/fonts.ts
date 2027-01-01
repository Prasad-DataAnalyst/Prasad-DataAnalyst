/**
 * The three standard PDF fonts the report is set in, and how text is fitted to them. Every PDF
 * reader carries these fonts (ISO 32000-1, section 9.6.2.2), so they are named, never embedded,
 * and their encoding, WinAnsiEncoding, holds one byte per character. The native engine has the
 * same tables and rules (crates/tracewell-engine/src/pdf.rs); a shared golden file proves both
 * write the same bytes.
 */

export type PdfFont = 'regular' | 'bold' | 'mono';

/** Each font with its resource name and the standard font it is. */
export const PDF_FONTS: readonly { font: PdfFont; resource: string; baseFont: string }[] = [
  { font: 'regular', resource: 'F1', baseFont: 'Helvetica' },
  { font: 'bold', resource: 'F2', baseFont: 'Helvetica-Bold' },
  { font: 'mono', resource: 'F3', baseFont: 'Courier' },
];

/**
 * Widths of codes 32 to 255 in thousandths of an em, from Adobe's metrics of the standard fonts;
 * 0 for the five codes WinAnsiEncoding leaves undefined, which are never written. The Euro sign,
 * absent from the 1997 metrics, has the width every Helvetica-compatible font gives it.
 */
const HELVETICA: readonly number[] = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833,
  722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556,
  556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334,
  260, 334, 584, 0, 556, 0, 222, 556, 333, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0, 0, 222, 222, 333, 333,
  350, 556, 1000, 333, 1000, 500, 333, 944, 0, 500, 667, 278, 333, 556, 556, 556, 556, 260, 556, 333, 737, 370, 556,
  584, 333, 737, 333, 400, 584, 333, 333, 333, 556, 537, 278, 333, 333, 365, 556, 834, 834, 834, 611, 667, 667, 667,
  667, 667, 667, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722,
  722, 722, 722, 667, 667, 611, 556, 556, 556, 556, 556, 556, 889, 500, 556, 556, 556, 556, 278, 278, 278, 278, 556,
  556, 556, 556, 556, 556, 556, 584, 611, 556, 556, 556, 556, 500, 556, 500,
];

const HELVETICA_BOLD: readonly number[] = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833,
  722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611,
  556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389,
  280, 389, 584, 0, 556, 0, 278, 556, 500, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0, 0, 278, 278, 500, 500,
  350, 556, 1000, 333, 1000, 556, 333, 944, 0, 500, 667, 278, 333, 556, 556, 556, 556, 280, 556, 333, 737, 370, 556,
  584, 333, 737, 333, 400, 584, 333, 333, 333, 611, 556, 278, 333, 333, 365, 556, 834, 834, 834, 611, 722, 722, 722,
  722, 722, 722, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722,
  722, 722, 722, 667, 667, 611, 556, 556, 556, 556, 556, 556, 889, 556, 556, 556, 556, 556, 278, 278, 278, 278, 611,
  611, 611, 611, 611, 611, 611, 584, 611, 611, 611, 611, 611, 556, 611, 556,
];

/** Every Courier glyph is 600 thousandths of an em wide. */
const COURIER = 600;

/** The characters WinAnsiEncoding places at codes 128 to 159, from beyond Latin-1. */
const SPECIALS: readonly (readonly [number, number])[] = [
  [0x20ac, 0x80],
  [0x201a, 0x82],
  [0x0192, 0x83],
  [0x201e, 0x84],
  [0x2026, 0x85],
  [0x2020, 0x86],
  [0x2021, 0x87],
  [0x02c6, 0x88],
  [0x2030, 0x89],
  [0x0160, 0x8a],
  [0x2039, 0x8b],
  [0x0152, 0x8c],
  [0x017d, 0x8e],
  [0x2018, 0x91],
  [0x2019, 0x92],
  [0x201c, 0x93],
  [0x201d, 0x94],
  [0x2022, 0x95],
  [0x2013, 0x96],
  [0x2014, 0x97],
  [0x02dc, 0x98],
  [0x2122, 0x99],
  [0x0161, 0x9a],
  [0x203a, 0x9b],
  [0x0153, 0x9c],
  [0x017e, 0x9e],
  [0x0178, 0x9f],
];
const TO_BYTE: ReadonlyMap<number, number> = new Map(SPECIALS);
const FROM_BYTE: ReadonlyMap<number, number> = new Map(SPECIALS.map(([u, b]) => [b, u]));

/** Symbols Tracewell's own texts use, spelled out in characters the fonts have. */
const SPELLED: ReadonlyMap<number, string> = new Map([
  [0x2212, '-'],
  [0x2192, '->'],
  [0x2264, '<='],
  [0x2265, '>='],
  [0x2260, '!='],
  // The subscript digits of a formula such as CO₂.
  ...Array.from({ length: 10 }, (_, digit): [number, string] => [0x2080 + digit, String(digit)]),
]);

/** White space, listed rather than taken from either language's definition, so both agree. */
const WHITE: ReadonlySet<number> = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006,
  0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
]);

/** The WinAnsiEncoding byte of a character, or null when the encoding has none for it. */
export function winAnsiByte(codePoint: number): number | null {
  if (codePoint >= 0x20 && codePoint <= 0x7e) return codePoint;
  // No-break space and soft hyphen are written as a space and dropped, never as their codes.
  if (codePoint >= 0xa1 && codePoint <= 0xff && codePoint !== 0xad) return codePoint;
  return TO_BYTE.get(codePoint) ?? null;
}

/** The character a WinAnsiEncoding byte stands for, or null for a code the report never writes. */
export function winAnsiChar(byte: number): string | null {
  if ((byte >= 0x20 && byte <= 0x7e) || (byte >= 0xa0 && byte <= 0xff)) return String.fromCharCode(byte);
  const u = FROM_BYTE.get(byte);
  return u === undefined ? null : String.fromCodePoint(u);
}

/**
 * Text as the report shows it: composed (NFC), each run of white space as one space and none at
 * either end, soft hyphens dropped, a few symbols spelled out, and any other character the fonts
 * lack shown as '?'. `lost` counts those question marks.
 */
export function pdfText(text: string): { text: string; lost: number } {
  let out = '';
  let lost = 0;
  let space = false;
  for (const ch of text.normalize('NFC')) {
    const cp = ch.codePointAt(0) as number;
    if (WHITE.has(cp)) {
      space = out !== '';
      continue;
    }
    if (cp === 0xad) continue;
    const piece = winAnsiByte(cp) === null ? SPELLED.get(cp) : ch;
    if (space) out += ' ';
    space = false;
    if (piece === undefined) {
      out += '?';
      lost++;
    } else {
      out += piece;
    }
  }
  return { text: out, lost };
}

function glyphWidth(ch: string, font: PdfFont): number {
  if (font === 'mono') return COURIER;
  const byte = winAnsiByte(ch.codePointAt(0) as number) ?? 0x3f;
  return (font === 'bold' ? HELVETICA_BOLD : HELVETICA)[byte - 32] ?? 0;
}

/** The width of text already fitted by pdfText, in thousandths of a point, at a whole point size. */
export function textWidth(text: string, font: PdfFont, size: number): number {
  let units = 0;
  for (const ch of text) units += glyphWidth(ch, font);
  return units * size;
}

/**
 * Text broken into lines no wider than `width` (thousandths of a point): words are kept whole
 * where they fit, and a word wider than a line is broken between characters. Empty text is one
 * empty line.
 */
export function wrapText(text: string, font: PdfFont, size: number, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (let word of text.split(' ')) {
    const candidate = line === '' ? word : `${line} ${word}`;
    if (textWidth(candidate, font, size) <= width) {
      line = candidate;
      continue;
    }
    if (line !== '') lines.push(line);
    while (textWidth(word, font, size) > width) {
      const chars = [...word];
      let used = glyphWidth(chars[0] as string, font) * size;
      let k = 1;
      while (k < chars.length && used + glyphWidth(chars[k] as string, font) * size <= width) {
        used += glyphWidth(chars[k] as string, font) * size;
        k++;
      }
      lines.push(chars.slice(0, k).join(''));
      word = chars.slice(k).join('');
    }
    line = word;
  }
  if (line !== '' || lines.length === 0) lines.push(line);
  return lines;
}
