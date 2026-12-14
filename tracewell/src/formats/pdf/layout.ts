/**
 * The report's layout: a document of headed sections, each paragraphs or a table, set on A4
 * pages. Every length is a whole number of thousandths of a point and every font size a whole
 * point, so the layout is exact integer arithmetic, the same in both engines.
 */
import { pdfText, textWidth, wrapText, type PdfFont } from './fonts';

/** The document information a reader shows: title, author, subject, the program, the time. */
export interface PdfInfo {
  title: string;
  author: string;
  subject: string;
  creator: string;
  /** ISO 8601 UTC, such as 2026-12-01T10:20:30.123Z. */
  created: string;
}

export interface PdfColumn {
  title: string;
  /** Thousandths of a point. */
  width: number;
  font: PdfFont;
}

export interface PdfTable {
  columns: PdfColumn[];
  /** Whether the column titles are shown, above the rows and again on each page the table runs to. */
  header: boolean;
  rows: string[][];
  /** Shown in place of a table with no rows. */
  empty: string;
}

export interface PdfSection {
  heading: string;
  paragraphs?: string[];
  table?: PdfTable;
}

export interface PdfReportDoc {
  title: string;
  subtitle: string[];
  /** Paragraphs between the subtitle and the first section. */
  notes: string[];
  /**
   * The files that hold the exact text of characters the fonts lack, which the note the report
   * then opens with names; a dataset's export package's when left out.
   */
  exactText?: string;
  /** Printed at the foot of every page, beside its number. */
  footer: string;
  sections: PdfSection[];
  info: PdfInfo;
}

export type PdfInk = 'black' | 'grey';

export type PdfItem =
  | { kind: 'text'; font: PdfFont; size: number; x: number; y: number; ink: PdfInk; text: string }
  | { kind: 'rule'; x1: number; y1: number; x2: number; y2: number };

export interface PdfPage {
  items: PdfItem[];
}

export interface PdfLayout {
  pages: PdfPage[];
  info: PdfInfo;
  /** Characters shown as '?' because the standard fonts lack them. */
  lost: number;
}

/** A4, in thousandths of a point. */
export const PAGE_WIDTH = 595_276;
export const PAGE_HEIGHT = 841_890;
export const MARGIN = 48_000;
/** The width text may take between the margins. */
export const CONTENT_WIDTH = PAGE_WIDTH - 2 * MARGIN;
const TOP = PAGE_HEIGHT - MARGIN;
const BOTTOM = 52_000;
const FOOTER_BASELINE = 30_000;
/** The space between table columns. */
const GAP = 6_000;

interface Style {
  font: PdfFont;
  size: number;
  /** From the top of the line to its baseline. */
  drop: number;
  lead: number;
  ink: PdfInk;
}

const TITLE: Style = { font: 'bold', size: 16, drop: 16_000, lead: 20_000, ink: 'black' };
const SUBTITLE: Style = { font: 'regular', size: 9, drop: 9_000, lead: 12_000, ink: 'grey' };
const HEADING: Style = { font: 'bold', size: 11, drop: 11_000, lead: 15_000, ink: 'black' };
const BODY: Style = { font: 'regular', size: 9, drop: 9_000, lead: 12_000, ink: 'black' };
const CELL_LEAD = 10_000;
const SECTION_GAP = 10_000;
const PARAGRAPH_GAP = 3_000;
const ROW_GAP = 2_000;

/** Cells share one baseline; checksums are set a point smaller in Courier, so 64 digits fit. */
function cellStyle(font: PdfFont): Style {
  return { font, size: font === 'mono' ? 7 : 8, drop: 8_000, lead: CELL_LEAD, ink: 'black' };
}

/** The files of a dataset's export package that hold the exact text of a report. */
const DATASET_EXACT_TEXT = 'manifest.json, issues.csv and audit.jsonl in the package';

/** The note the report opens with when some characters could not be shown, naming where the exact text is. */
export function lostNote(lost: number, exactText: string = DATASET_EXACT_TEXT): string {
  return (
    `${lost} character${lost === 1 ? ' is' : 's are'} outside the character set of the standard PDF fonts ` +
    `and shown as ?. ${exactText} hold the exact text.`
  );
}

/** Sets the document on pages. Text is fitted to the fonts first (pdfText), and counted. */
export function layoutReport(doc: PdfReportDoc): PdfLayout {
  let lost = 0;
  const fit = (text: string): string => {
    const t = pdfText(text);
    lost += t.lost;
    return t.text;
  };
  const title = fit(doc.title);
  const subtitle = doc.subtitle.map(fit);
  const notes = doc.notes.map(fit);
  const footer = fit(doc.footer);
  const sections = doc.sections.map((s) => ({
    heading: fit(s.heading),
    paragraphs: (s.paragraphs ?? []).map(fit),
    table:
      s.table === undefined
        ? null
        : {
            ...s.table,
            columns: s.table.columns.map((c) => ({ ...c, title: fit(c.title) })),
            rows: s.table.rows.map((r) => s.table?.columns.map((_, j) => fit(r[j] ?? '')) ?? []),
            empty: fit(s.table.empty),
          },
  }));
  const opening = lost > 0 ? [lostNote(lost, doc.exactText), ...notes] : notes;

  const pages: PdfPage[] = [];
  let items: PdfItem[] = [];
  let y = 0;
  const newPage = () => {
    items = [];
    pages.push({ items });
    y = TOP;
  };
  const fits = (height: number) => y - height >= BOTTOM;
  const put = (text: string, style: Style, x: number) => {
    if (text !== '')
      items.push({ kind: 'text', font: style.font, size: style.size, x, y: y - style.drop, ink: style.ink, text });
  };
  const lines = (text: string, style: Style) => {
    for (const line of wrapText(text, style.font, style.size, CONTENT_WIDTH)) {
      if (!fits(style.lead)) newPage();
      put(line, style, MARGIN);
      y -= style.lead;
    }
  };

  newPage();
  lines(title, TITLE);
  y -= 4_000;
  for (const s of subtitle) lines(s, SUBTITLE);
  for (const note of opening) {
    y -= PARAGRAPH_GAP * 2;
    lines(note, BODY);
  }
  for (const section of sections) {
    // A heading stays on the page of the first two lines that follow it.
    if (fits(SECTION_GAP + HEADING.lead + 2 * CELL_LEAD)) y -= SECTION_GAP;
    else newPage();
    put(section.heading, HEADING, MARGIN);
    y -= HEADING.lead;
    for (const p of section.paragraphs) {
      lines(p, BODY);
      y -= PARAGRAPH_GAP;
    }
    const table = section.table;
    if (table === null) continue;
    if (table.rows.length === 0) {
      lines(table.empty, BODY);
      y -= PARAGRAPH_GAP;
      continue;
    }
    const xs: number[] = [];
    let x = MARGIN;
    for (const c of table.columns) {
      xs.push(x);
      x += c.width;
    }
    const headLines = table.columns.map((c) => wrapText(c.title, 'bold', 8, c.width - GAP));
    const headHeight = table.header ? Math.max(...headLines.map((l) => l.length)) * CELL_LEAD + 4_000 : 0;
    const head = () => {
      if (!table.header) return;
      const n = Math.max(...headLines.map((l) => l.length));
      for (let k = 0; k < n; k++) {
        table.columns.forEach((_, j) => put(headLines[j]?.[k] ?? '', cellStyle('bold'), xs[j] as number));
        y -= CELL_LEAD;
      }
      y -= 1_000;
      items.push({ kind: 'rule', x1: MARGIN, y1: y, x2: MARGIN + CONTENT_WIDTH, y2: y });
      y -= 3_000;
    };
    if (!fits(headHeight + CELL_LEAD)) newPage();
    head();
    for (const row of table.rows) {
      const cells = table.columns.map((c, j) => wrapText(row[j] ?? '', c.font, cellStyle(c.font).size, c.width - GAP));
      const n = Math.max(...cells.map((c) => c.length));
      for (let k = 0; k < n; k++) {
        if (!fits(CELL_LEAD)) {
          newPage();
          head();
        }
        table.columns.forEach((c, j) => put(cells[j]?.[k] ?? '', cellStyle(c.font), xs[j] as number));
        y -= CELL_LEAD;
      }
      y -= ROW_GAP;
    }
  }

  pages.forEach((page, i) => {
    const label = `Page ${i + 1} of ${pages.length}`;
    if (footer !== '') {
      page.items.push({
        kind: 'text',
        font: 'regular',
        size: 7,
        x: MARGIN,
        y: FOOTER_BASELINE,
        ink: 'grey',
        text: footer,
      });
    }
    page.items.push({
      kind: 'text',
      font: 'regular',
      size: 7,
      x: MARGIN + CONTENT_WIDTH - textWidth(label, 'regular', 7),
      y: FOOTER_BASELINE,
      ink: 'grey',
      text: label,
    });
  });
  return { pages, info: doc.info, lost };
}
