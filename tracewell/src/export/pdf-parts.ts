/** The parts that the PDF documents of every export are made of: headed tables, and lists of facts. */
import { CONTENT_WIDTH, type PdfColumn, type PdfSection } from '@tw/formats-pdf';

export const column = (title: string, width: number, font: PdfColumn['font'] = 'regular'): PdfColumn => ({
  title,
  width,
  font,
});

/** A column of checksums, wide enough to hold each on one line. */
export const checksum = (title: string): PdfColumn => column(title, 276_000, 'mono');

export function table(
  heading: string,
  columns: PdfColumn[],
  rows: string[][],
  empty: string,
  paragraphs?: string[],
): PdfSection {
  const t = { columns, header: true, rows, empty };
  return paragraphs === undefined ? { heading, table: t } : { heading, paragraphs, table: t };
}

/** Items and their values, without column titles. */
export function itemTable(heading: string, rows: string[][]): PdfSection {
  const columns = [column('Item', 130_000, 'bold'), column('Value', CONTENT_WIDTH - 130_000)];
  return { heading, table: { columns, header: false, rows, empty: '' } };
}
