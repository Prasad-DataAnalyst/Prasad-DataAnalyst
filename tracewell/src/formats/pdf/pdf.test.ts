import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CONTENT_WIDTH,
  PdfFormatError,
  layoutReport,
  lostNote,
  pdfDate,
  pdfNumber,
  pdfText,
  readPdf,
  textWidth,
  winAnsiByte,
  winAnsiChar,
  wrapText,
  writePdf,
  type PdfReportDoc,
} from './index';

const HASH = 'a3f1'.repeat(16);

/** A report of three sections, the last a table long enough to run onto a second page. */
export function sampleDoc(): PdfReportDoc {
  return {
    title: 'Data report: Daily production – Field Ø',
    subtitle: ['Project North Sea (p1)', 'Export e1, created 2026-12-01T10:20:30.123Z by Prasad (analyst)'],
    notes: [],
    footer: 'Tracewell export e1',
    sections: [
      {
        heading: 'Summary',
        table: {
          columns: [
            { title: 'Item', width: 130_000, font: 'bold' },
            { title: 'Value', width: CONTENT_WIDTH - 130_000, font: 'regular' },
          ],
          header: false,
          rows: [
            ['Rows', '1,234'],
            ['Conventions', 'standard conditions 15 °C and 101.325 kPa, energy in GJ'],
            ['Data digest', HASH],
          ],
          empty: 'Nothing.',
        },
      },
      {
        heading: 'About this report',
        paragraphs: [
          'A paragraph long enough to be broken into several lines when it is set at nine points across the width of an A4 page between its margins, with a symbol or two: ≤ 5 → 4 − 1, and Δ which the fonts lack.',
        ],
      },
      {
        heading: 'Decisions',
        table: {
          columns: [
            { title: 'No.', width: 30_000, font: 'regular' },
            { title: 'Reason', width: CONTENT_WIDTH - 30_000 - 276_000, font: 'regular' },
            { title: 'SHA-256', width: 276_000, font: 'mono' },
          ],
          header: true,
          rows: Array.from({ length: 140 }, (_, i) => [
            String(i + 1),
            i % 7 === 0
              ? 'A long reason (with parentheses) that wraps onto a second line of its cell, and a backslash \\.'
              : 'Checked',
            HASH,
          ]),
          empty: 'No decisions.',
        },
      },
    ],
    info: {
      title: 'Data report: Daily production – Field Ø',
      author: 'Prasad (Prasad-DataAnalyst)',
      subject: 'Tracewell export e1',
      creator: 'Tracewell Data Workbench 0.1.0',
      created: '2026-12-01T10:20:30.123Z',
    },
  };
}

describe('text in the standard fonts', () => {
  it('maps characters to WinAnsiEncoding and back', () => {
    expect(winAnsiByte(0x41)).toBe(0x41);
    expect(winAnsiByte(0xe9)).toBe(0xe9);
    expect(winAnsiByte(0x20ac)).toBe(0x80);
    expect(winAnsiByte(0x2014)).toBe(0x97);
    expect(winAnsiByte(0x203a)).toBe(0x9b);
    expect(winAnsiByte(0xa0)).toBeNull();
    expect(winAnsiByte(0x3b4)).toBeNull();
    expect(winAnsiChar(0x80)).toBe('€');
    expect(winAnsiChar(0x9b)).toBe('›');
    expect(winAnsiChar(0x81)).toBeNull();
  });

  it('joins white space, composes characters, spells out symbols and counts what it cannot show', () => {
    expect(pdfText('  a\t\nb  c d  ')).toEqual({ text: 'a b c d', lost: 0 });
    expect(pdfText('Café soft­hyphen')).toEqual({ text: 'Café softhyphen', lost: 0 });
    expect(pdfText('x ≤ 5 → y − 1 ≠ z ≥ 0')).toEqual({ text: 'x <= 5 -> y - 1 != z >= 0', lost: 0 });
    expect(pdfText('CO₂ and C₁₀H₂₂')).toEqual({ text: 'CO2 and C10H22', lost: 0 });
    expect(pdfText('CO² in Δ°C, Ωmega, 北海')).toEqual({ text: 'CO² in ?°C, ?mega, ??', lost: 4 });
    expect(pdfText('')).toEqual({ text: '', lost: 0 });
  });

  it('measures text in thousandths of a point', () => {
    expect(textWidth('Hello', 'regular', 10)).toBe((722 + 556 + 222 + 222 + 556) * 10);
    expect(textWidth('Hello', 'bold', 10)).toBe((722 + 556 + 278 + 278 + 611) * 10);
    expect(textWidth(HASH, 'mono', 7)).toBe(64 * 600 * 7);
    expect(textWidth('€', 'regular', 1)).toBe(556);
  });

  it('wraps at spaces, breaks a word wider than a line, and keeps an empty line', () => {
    const width = textWidth('aaaa bbbb', 'regular', 10);
    expect(wrapText('aaaa bbbb cccc', 'regular', 10, width)).toEqual(['aaaa bbbb', 'cccc']);
    expect(wrapText('abcdefghij', 'mono', 10, 6000 * 4)).toEqual(['abcd', 'efgh', 'ij']);
    expect(wrapText('x abcdefghij', 'mono', 10, 6000 * 4)).toEqual(['x', 'abcd', 'efgh', 'ij']);
    expect(wrapText('', 'regular', 8, 1000)).toEqual(['']);
  });

  it('writes lengths and dates as PDF does', () => {
    expect([56_000, 785_890, 595_276, -1_500, 0, 7].map(pdfNumber)).toEqual([
      '56',
      '785.89',
      '595.276',
      '-1.5',
      '0',
      '0.007',
    ]);
    expect(pdfDate('2026-12-01T10:20:30.123Z')).toBe('D:20261201102030Z');
  });
});

describe('the report layout and file', () => {
  it('sets every section on A4 pages, repeats a table header on each page and numbers the pages', () => {
    const layout = layoutReport(sampleDoc());
    expect(layout.lost).toBe(1);
    expect(layout.pages.length).toBe(3);
    const texts = layout.pages.map((p) => p.items.flatMap((i) => (i.kind === 'text' ? [i.text] : [])));
    expect(texts[0]?.slice(0, 3)).toEqual([
      'Data report: Daily production – Field Ø',
      'Project North Sea (p1)',
      'Export e1, created 2026-12-01T10:20:30.123Z by Prasad (analyst)',
    ]);
    // The note on what could not be shown comes first, wrapped like any paragraph.
    expect(`${texts[0]?.[3]} ${texts[0]?.[4]}`).toBe(lostNote(1));
    expect(texts[1]?.slice(0, 3)).toEqual(['No.', 'Reason', 'SHA-256']);
    expect(texts[2]?.slice(0, 3)).toEqual(['No.', 'Reason', 'SHA-256']);
    expect(texts.map((t) => t.at(-1))).toEqual(['Page 1 of 3', 'Page 2 of 3', 'Page 3 of 3']);
    expect(texts.flat().filter((t) => t === HASH)).toHaveLength(141);
    // Every text stays inside the page's margins.
    for (const page of layout.pages) {
      for (const item of page.items) {
        if (item.kind !== 'text') continue;
        expect(item.x).toBeGreaterThanOrEqual(48_000);
        expect(item.x + textWidth(item.text, item.font, item.size)).toBeLessThanOrEqual(48_000 + CONTENT_WIDTH);
        expect(item.y).toBeGreaterThanOrEqual(30_000);
      }
    }
  });

  it('writes a file its own reader reads back exactly as laid out', () => {
    const layout = layoutReport(sampleDoc());
    const bytes = writePdf(layout);
    if (process.env['TW_PDF_SAMPLE'] !== undefined) writeFileSync(process.env['TW_PDF_SAMPLE'], bytes);
    const read = readPdf(bytes);
    expect(read.version).toBe('1.7');
    expect(read.info).toMatchObject({
      Title: 'Data report: Daily production – Field Ø',
      Author: 'Prasad (Prasad-DataAnalyst)',
      Creator: 'Tracewell Data Workbench 0.1.0',
      CreationDate: 'D:20261201102030Z',
    });
    expect(read.pages.map((p) => p.mediaBox)).toEqual(layout.pages.map(() => [0, 0, 595_276, 841_890]));
    expect(read.pages[0]?.fonts).toEqual({
      F1: { baseFont: 'Helvetica', encoding: 'WinAnsiEncoding' },
      F2: { baseFont: 'Helvetica-Bold', encoding: 'WinAnsiEncoding' },
      F3: { baseFont: 'Courier', encoding: 'WinAnsiEncoding' },
    });
    const base = { regular: 'Helvetica', bold: 'Helvetica-Bold', mono: 'Courier' } as const;
    expect(read.pages.map((p) => p.texts)).toEqual(
      layout.pages.map((p) =>
        p.items.flatMap((i) =>
          i.kind === 'text' ? [{ font: base[i.font], size: i.size, x: i.x, y: i.y, text: i.text }] : [],
        ),
      ),
    );
    // The same layout gives the same bytes.
    expect(writePdf(layoutReport(sampleDoc()))).toEqual(bytes);
  });

  it('matches the golden file the native engine also writes', () => {
    const doc = JSON.parse(
      readFileSync(new URL('./__fixtures__/report-doc.json', import.meta.url), 'utf8'),
    ) as PdfReportDoc;
    const golden = new URL('./__fixtures__/report-doc.pdf', import.meta.url);
    const bytes = writePdf(layoutReport(doc));
    if (process.env['TW_PDF_GOLDEN'] === 'write') writeFileSync(golden, bytes);
    expect(Buffer.from(bytes).equals(readFileSync(golden))).toBe(true);
  });

  it('refuses a file that is not a well-formed PDF', () => {
    const bytes = writePdf(layoutReport(sampleDoc()));
    const text = new TextDecoder('latin1').decode(bytes);
    const bad = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
    expect(() => readPdf(bytes.subarray(0, bytes.length - 40))).toThrow(PdfFormatError);
    expect(() => readPdf(bad(text.replace('%PDF-1.7', '%PFD-1.7')))).toThrow(/PDF header/);
    expect(() => readPdf(bad(text.replace(/startxref\n\d+/, 'startxref\n12')))).toThrow(/cross-reference/);
    expect(() => readPdf(bad(text.replace('2 0 obj', '2 1 obj')))).toThrow(/Object 2 is not where/);
    expect(() => readPdf(bad(text.replace('/Count 3', '/Count 9')))).toThrow(/counts 9 pages but holds 3/);
  });
});
