/**
 * Writes a laid-out report as a PDF 1.7 file. The file is reproducible: nothing in it comes from
 * the clock or chance, the document ID is a digest of what precedes it, and the content streams
 * are left uncompressed, so both engines write the same bytes for the same layout.
 */
import { sha256Hex } from '@tw/io';
import { PDF_FONTS, winAnsiByte } from './fonts';
import { PAGE_HEIGHT, PAGE_WIDTH, type PdfInfo, type PdfItem, type PdfLayout } from './layout';

const encoder = new TextEncoder();

/** A length in thousandths of a point as PDF writes it: 56000 → 56, 785890 → 785.89. */
export function pdfNumber(milli: number): string {
  const sign = milli < 0 ? '-' : '';
  const a = Math.abs(milli);
  const whole = Math.floor(a / 1000);
  const frac = a % 1000;
  if (frac === 0) return `${sign}${whole}`;
  return `${sign}${whole}.${String(frac).padStart(3, '0').replace(/0+$/, '')}`;
}

/** A literal string of WinAnsiEncoding bytes, with anything outside printable ASCII escaped. */
function literal(text: string): string {
  let out = '(';
  for (const ch of text) {
    const b = winAnsiByte(ch.codePointAt(0) as number) ?? 0x3f;
    if (b === 0x28 || b === 0x29 || b === 0x5c) out += `\\${String.fromCharCode(b)}`;
    else if (b >= 0x20 && b <= 0x7e) out += String.fromCharCode(b);
    else out += `\\${b.toString(8).padStart(3, '0')}`;
  }
  return `${out})`;
}

/** Text in a hexadecimal UTF-16BE string with its byte-order mark, as document information takes it. */
function utf16(text: string): string {
  let out = '<FEFF';
  for (let i = 0; i < text.length; i++) out += text.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  return `${out}>`;
}

/** 2026-12-01T10:20:30.123Z → D:20261201102030Z */
export function pdfDate(iso: string): string {
  const d = (from: number, to: number) => iso.slice(from, to);
  return `D:${d(0, 4)}${d(5, 7)}${d(8, 10)}${d(11, 13)}${d(14, 16)}${d(17, 19)}Z`;
}

function content(items: readonly PdfItem[]): string {
  const resource = new Map(PDF_FONTS.map((f) => [f.font, f.resource]));
  let out = '';
  for (const item of items) {
    if (item.kind === 'rule') {
      const p = [item.x1, item.y1, item.x2, item.y2].map(pdfNumber);
      out += `0.7 G 0.5 w ${p[0]} ${p[1]} m ${p[2]} ${p[3]} l S\n`;
    } else {
      const ink = item.ink === 'grey' ? '0.4' : '0';
      out +=
        `${ink} g BT /${resource.get(item.font) ?? 'F1'} ${item.size} Tf ` +
        `${pdfNumber(item.x)} ${pdfNumber(item.y)} Td ${literal(item.text)} Tj ET\n`;
    }
  }
  return out;
}

function infoDictionary(info: PdfInfo): string {
  const date = `(${pdfDate(info.created)})`;
  return (
    `<< /Title ${utf16(info.title)} /Author ${utf16(info.author)} /Subject ${utf16(info.subject)} ` +
    `/Creator ${utf16(info.creator)} /Producer ${utf16(info.creator)} /CreationDate ${date} /ModDate ${date} >>`
  );
}

export function writePdf(layout: PdfLayout): Uint8Array {
  const pageCount = layout.pages.length;
  const pageObject = (i: number) => 7 + 2 * i;
  const bodies: string[] = [
    '<< /Type /Catalog /Pages 2 0 R /Lang (en) /ViewerPreferences << /DisplayDocTitle true >> >>',
    `<< /Type /Pages /Kids [${layout.pages.map((_, i) => `${pageObject(i)} 0 R`).join(' ')}] /Count ${pageCount} >>`,
    ...PDF_FONTS.map((f) => `<< /Type /Font /Subtype /Type1 /BaseFont /${f.baseFont} /Encoding /WinAnsiEncoding >>`),
    infoDictionary(layout.info),
  ];
  const fonts = PDF_FONTS.map((f, i) => `/${f.resource} ${3 + i} 0 R`).join(' ');
  const box = `[0 0 ${pdfNumber(PAGE_WIDTH)} ${pdfNumber(PAGE_HEIGHT)}]`;
  layout.pages.forEach((page, i) => {
    const stream = content(page.items);
    bodies.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox ${box} /Resources << /Font << ${fonts} >> >> /Contents ${pageObject(i) + 1} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
    );
  });

  // Everything after the header's binary marker is ASCII, so string lengths are byte counts.
  const head = new Uint8Array([...encoder.encode('%PDF-1.7\n%'), 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]);
  let text = '';
  const offsets: number[] = [];
  bodies.forEach((body, i) => {
    offsets.push(head.length + text.length);
    text += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = head.length + text.length;
  const before = new Uint8Array(xrefAt);
  before.set(head);
  before.set(encoder.encode(text), head.length);
  const id = sha256Hex(before).slice(0, 32);
  let tail = `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) tail += `${String(o).padStart(10, '0')} 00000 n \n`;
  tail +=
    `trailer\n<< /Size ${bodies.length + 1} /Root 1 0 R /Info 6 0 R /ID [<${id}> <${id}>] >>\n` +
    `startxref\n${xrefAt}\n%%EOF\n`;
  const end = encoder.encode(tail);
  const out = new Uint8Array(before.length + end.length);
  out.set(before);
  out.set(end, before.length);
  return out;
}
