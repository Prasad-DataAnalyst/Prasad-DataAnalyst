// Public entry point of the formats-pdf module, imported elsewhere as '@tw/formats-pdf': the PDF
// report's layout and writer, set in the standard fonts, and the reader the export read-back uses.

export type { PdfFont } from './fonts';
export { PDF_FONTS, pdfText, textWidth, winAnsiByte, winAnsiChar, wrapText } from './fonts';
export type {
  PdfColumn,
  PdfInfo,
  PdfInk,
  PdfItem,
  PdfLayout,
  PdfPage,
  PdfReportDoc,
  PdfSection,
  PdfTable,
} from './layout';
export { CONTENT_WIDTH, MARGIN, PAGE_HEIGHT, PAGE_WIDTH, layoutReport, lostNote } from './layout';
export { pdfDate, pdfNumber, writePdf } from './writer';
export type { PdfRead, PdfReadPage, PdfReadText } from './reader';
export { PdfFormatError, readPdf } from './reader';
