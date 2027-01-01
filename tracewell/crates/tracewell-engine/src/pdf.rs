//! The PDF report's text, layout, writer and reader (formats/pdf in the TypeScript engine, SAD
//! decision D-25). The report is set in three of the standard PDF fonts, which every reader
//! carries, so they are named and never embedded; their encoding, WinAnsiEncoding, holds one
//! byte per character. Every length is a whole number of thousandths of a point and every font
//! size a whole point, so the layout is integer arithmetic, and the file holds nothing from the
//! clock or chance: both engines write the same bytes for the same document, which the golden
//! file src/formats/pdf/__fixtures__/report-doc.pdf proves.

use crate::canonical::sha256_hex;
use std::collections::BTreeMap;
use unicode_normalization::UnicodeNormalization;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Font {
    Regular,
    Bold,
    Mono,
}

impl Font {
    /// The page resource that names the font.
    pub fn resource(self) -> &'static str {
        match self {
            Font::Regular => "F1",
            Font::Bold => "F2",
            Font::Mono => "F3",
        }
    }

    /// The standard font it is.
    pub fn base_font(self) -> &'static str {
        match self {
            Font::Regular => "Helvetica",
            Font::Bold => "Helvetica-Bold",
            Font::Mono => "Courier",
        }
    }
}

#[cfg(test)]
impl Font {
    fn named(name: &str) -> Option<Font> {
        match name {
            "regular" => Some(Font::Regular),
            "bold" => Some(Font::Bold),
            "mono" => Some(Font::Mono),
            _ => None,
        }
    }
}

pub const FONTS: [Font; 3] = [Font::Regular, Font::Bold, Font::Mono];

// Widths of codes 32 to 255 in thousandths of an em, from Adobe's metrics of the standard fonts;
// 0 for the five codes WinAnsiEncoding leaves undefined, which are never written. The Euro sign,
// absent from the 1997 metrics, has the width every Helvetica-compatible font gives it.
const HELVETICA: [i64; 224] = [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556,
    556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667,
    611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667,
    667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500,
    222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
    0, 556, 0, 222, 556, 333, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0, 0, 222, 222,
    333, 333, 350, 556, 1000, 333, 1000, 500, 333, 944, 0, 500, 667, 278, 333, 556, 556, 556, 556,
    260, 556, 333, 737, 370, 556, 584, 333, 737, 333, 400, 584, 333, 333, 333, 556, 537, 278, 333,
    333, 365, 556, 834, 834, 834, 611, 667, 667, 667, 667, 667, 667, 1000, 722, 667, 667, 667, 667,
    278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667,
    611, 556, 556, 556, 556, 556, 556, 889, 500, 556, 556, 556, 556, 278, 278, 278, 278, 556, 556,
    556, 556, 556, 556, 556, 584, 611, 556, 556, 556, 556, 500, 556, 500,
];

const HELVETICA_BOLD: [i64; 224] = [
    278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556,
    556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667,
    611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667,
    667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556,
    278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
    0, 556, 0, 278, 556, 500, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0, 0, 278, 278,
    500, 500, 350, 556, 1000, 333, 1000, 556, 333, 944, 0, 500, 667, 278, 333, 556, 556, 556, 556,
    280, 556, 333, 737, 370, 556, 584, 333, 737, 333, 400, 584, 333, 333, 333, 611, 556, 278, 333,
    333, 365, 556, 834, 834, 834, 611, 722, 722, 722, 722, 722, 722, 1000, 722, 667, 667, 667, 667,
    278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667,
    611, 556, 556, 556, 556, 556, 556, 889, 556, 556, 556, 556, 556, 278, 278, 278, 278, 611, 611,
    611, 611, 611, 611, 611, 584, 611, 611, 611, 611, 611, 556, 611, 556,
];

/// Every Courier glyph is 600 thousandths of an em wide.
const COURIER: i64 = 600;

/// The characters WinAnsiEncoding places at codes 128 to 159, from beyond Latin-1.
const SPECIALS: [(u32, u8); 27] = [
    (0x20ac, 0x80),
    (0x201a, 0x82),
    (0x0192, 0x83),
    (0x201e, 0x84),
    (0x2026, 0x85),
    (0x2020, 0x86),
    (0x2021, 0x87),
    (0x02c6, 0x88),
    (0x2030, 0x89),
    (0x0160, 0x8a),
    (0x2039, 0x8b),
    (0x0152, 0x8c),
    (0x017d, 0x8e),
    (0x2018, 0x91),
    (0x2019, 0x92),
    (0x201c, 0x93),
    (0x201d, 0x94),
    (0x2022, 0x95),
    (0x2013, 0x96),
    (0x2014, 0x97),
    (0x02dc, 0x98),
    (0x2122, 0x99),
    (0x0161, 0x9a),
    (0x203a, 0x9b),
    (0x0153, 0x9c),
    (0x017e, 0x9e),
    (0x0178, 0x9f),
];

/// Symbols Tracewell's own texts use, spelled out in characters the fonts have.
const SPELLED: [(u32, &str); 15] = [
    (0x2212, "-"),
    (0x2192, "->"),
    (0x2264, "<="),
    (0x2265, ">="),
    (0x2260, "!="),
    // The subscript digits of a formula such as CO₂.
    (0x2080, "0"),
    (0x2081, "1"),
    (0x2082, "2"),
    (0x2083, "3"),
    (0x2084, "4"),
    (0x2085, "5"),
    (0x2086, "6"),
    (0x2087, "7"),
    (0x2088, "8"),
    (0x2089, "9"),
];

/// White space, listed rather than taken from either language's definition, so both agree.
const WHITE: [u32; 26] = [
    0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004,
    0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
];

/// The WinAnsiEncoding byte of a character, or None when the encoding has none for it.
pub fn win_ansi_byte(code_point: u32) -> Option<u8> {
    if (0x20..=0x7e).contains(&code_point) {
        return Some(code_point as u8);
    }
    // No-break space and soft hyphen are written as a space and dropped, never as their codes.
    if (0xa1..=0xff).contains(&code_point) && code_point != 0xad {
        return Some(code_point as u8);
    }
    SPECIALS
        .iter()
        .find(|(u, _)| *u == code_point)
        .map(|(_, b)| *b)
}

/// The character a WinAnsiEncoding byte stands for, or None for a code the report never writes.
pub fn win_ansi_char(byte: u8) -> Option<char> {
    if (0x20..=0x7e).contains(&byte) || byte >= 0xa0 {
        return Some(byte as char);
    }
    SPECIALS
        .iter()
        .find(|(_, b)| *b == byte)
        .and_then(|(u, _)| char::from_u32(*u))
}

/// Text as the report shows it (pdfText): composed (NFC), each run of white space as one space
/// and none at either end, soft hyphens dropped, a few symbols spelled out, and any other
/// character the fonts lack shown as '?'. The count is of those question marks.
pub fn pdf_text(text: &str) -> (String, usize) {
    let mut out = String::new();
    let mut lost = 0;
    let mut space = false;
    for ch in text.nfc() {
        let cp = ch as u32;
        if WHITE.contains(&cp) {
            space = !out.is_empty();
            continue;
        }
        if cp == 0xad {
            continue;
        }
        let spelled = SPELLED.iter().find(|(u, _)| *u == cp).map(|(_, s)| *s);
        if space {
            out.push(' ');
        }
        space = false;
        if win_ansi_byte(cp).is_some() {
            out.push(ch);
        } else if let Some(s) = spelled {
            out.push_str(s);
        } else {
            out.push('?');
            lost += 1;
        }
    }
    (out, lost)
}

fn glyph_width(ch: char, font: Font) -> i64 {
    if font == Font::Mono {
        return COURIER;
    }
    let byte = win_ansi_byte(ch as u32).unwrap_or(0x3f) as usize;
    let table = if font == Font::Bold {
        &HELVETICA_BOLD
    } else {
        &HELVETICA
    };
    table.get(byte.wrapping_sub(32)).copied().unwrap_or(0)
}

/// The width of text already fitted by pdf_text, in thousandths of a point, at a whole point size.
pub fn text_width(text: &str, font: Font, size: i64) -> i64 {
    text.chars().map(|c| glyph_width(c, font)).sum::<i64>() * size
}

/// Text broken into lines no wider than `width` (wrapText): words kept whole where they fit, a
/// word wider than a line broken between characters, and empty text as one empty line.
pub fn wrap_text(text: &str, font: Font, size: i64, width: i64) -> Vec<String> {
    let mut lines = Vec::new();
    let mut line = String::new();
    for w in text.split(' ') {
        let mut word = w.to_string();
        let candidate = if line.is_empty() {
            word.clone()
        } else {
            format!("{line} {word}")
        };
        if text_width(&candidate, font, size) <= width {
            line = candidate;
            continue;
        }
        if !line.is_empty() {
            lines.push(std::mem::take(&mut line));
        }
        while text_width(&word, font, size) > width {
            let chars: Vec<char> = word.chars().collect();
            let mut used = glyph_width(chars[0], font) * size;
            let mut k = 1;
            while k < chars.len() && used + glyph_width(chars[k], font) * size <= width {
                used += glyph_width(chars[k], font) * size;
                k += 1;
            }
            lines.push(chars[..k].iter().collect());
            word = chars[k..].iter().collect();
        }
        line = word;
    }
    if !line.is_empty() || lines.is_empty() {
        lines.push(line);
    }
    lines
}

// ---------------------------------------------------------------------------------------------
// The document and its layout (layout.ts)

/// The document information a reader shows.
#[derive(Clone, Debug, PartialEq)]
pub struct Info {
    pub title: String,
    pub author: String,
    pub subject: String,
    pub creator: String,
    /// ISO 8601 UTC, such as 2026-12-01T10:20:30.123Z.
    pub created: String,
}

#[derive(Clone, Debug)]
pub struct Column {
    pub title: String,
    /// Thousandths of a point.
    pub width: i64,
    pub font: Font,
}

#[derive(Clone, Debug)]
pub struct Table {
    pub columns: Vec<Column>,
    /// Whether the column titles are shown, above the rows and on each page the table runs to.
    pub header: bool,
    pub rows: Vec<Vec<String>>,
    /// Shown in place of a table with no rows.
    pub empty: String,
}

#[derive(Clone, Debug)]
pub struct Section {
    pub heading: String,
    pub paragraphs: Vec<String>,
    pub table: Option<Table>,
}

#[derive(Clone, Debug)]
pub struct Doc {
    pub title: String,
    pub subtitle: Vec<String>,
    /// Paragraphs between the subtitle and the first section.
    pub notes: Vec<String>,
    /// The files that hold the exact text of characters the fonts lack, which the note the report
    /// then opens with names; a dataset's export package's when None (PdfReportDoc.exactText).
    pub exact_text: Option<String>,
    /// Printed at the foot of every page, beside its number.
    pub footer: String,
    pub sections: Vec<Section>,
    pub info: Info,
}

#[cfg(test)]
impl Doc {
    /// A document as the TypeScript engine's PdfReportDoc writes it in JSON (the golden file).
    pub fn from_json(v: &serde_json::Value) -> Option<Doc> {
        let s = |v: &serde_json::Value| v.as_str().map(String::from);
        let list = |v: &serde_json::Value| -> Option<Vec<String>> {
            v.as_array()?.iter().map(s).collect()
        };
        let sections = v["sections"]
            .as_array()?
            .iter()
            .map(|x| {
                let table = match x.get("table") {
                    None => None,
                    Some(t) => Some(Table {
                        columns: t["columns"]
                            .as_array()?
                            .iter()
                            .map(|c| {
                                Some(Column {
                                    title: s(&c["title"])?,
                                    width: c["width"].as_i64()?,
                                    font: Font::named(c["font"].as_str()?)?,
                                })
                            })
                            .collect::<Option<Vec<_>>>()?,
                        header: t["header"].as_bool()?,
                        rows: t["rows"]
                            .as_array()?
                            .iter()
                            .map(list)
                            .collect::<Option<Vec<_>>>()?,
                        empty: s(&t["empty"])?,
                    }),
                };
                Some(Section {
                    heading: s(&x["heading"])?,
                    paragraphs: match x.get("paragraphs") {
                        None => Vec::new(),
                        Some(p) => list(p)?,
                    },
                    table,
                })
            })
            .collect::<Option<Vec<_>>>()?;
        let i = &v["info"];
        Some(Doc {
            title: s(&v["title"])?,
            subtitle: list(&v["subtitle"])?,
            notes: list(&v["notes"])?,
            exact_text: v.get("exactText").and_then(s),
            footer: s(&v["footer"])?,
            sections,
            info: Info {
                title: s(&i["title"])?,
                author: s(&i["author"])?,
                subject: s(&i["subject"])?,
                creator: s(&i["creator"])?,
                created: s(&i["created"])?,
            },
        })
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Item {
    Text {
        font: Font,
        size: i64,
        x: i64,
        y: i64,
        grey: bool,
        text: String,
    },
    Rule {
        x1: i64,
        y1: i64,
        x2: i64,
        y2: i64,
    },
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Page {
    pub items: Vec<Item>,
}

#[derive(Clone, Debug)]
pub struct Layout {
    pub pages: Vec<Page>,
    pub info: Info,
}

/// A4, in thousandths of a point.
pub const PAGE_WIDTH: i64 = 595_276;
pub const PAGE_HEIGHT: i64 = 841_890;
pub const MARGIN: i64 = 48_000;
/// The width text may take between the margins.
pub const CONTENT_WIDTH: i64 = PAGE_WIDTH - 2 * MARGIN;
const TOP: i64 = PAGE_HEIGHT - MARGIN;
const BOTTOM: i64 = 52_000;
const FOOTER_BASELINE: i64 = 30_000;
/// The space between table columns.
const GAP: i64 = 6_000;
const CELL_LEAD: i64 = 10_000;
const SECTION_GAP: i64 = 10_000;
const PARAGRAPH_GAP: i64 = 3_000;
const ROW_GAP: i64 = 2_000;

#[derive(Clone, Copy)]
struct Style {
    font: Font,
    size: i64,
    /// From the top of the line to its baseline.
    drop: i64,
    lead: i64,
    grey: bool,
}

const TITLE: Style = Style {
    font: Font::Bold,
    size: 16,
    drop: 16_000,
    lead: 20_000,
    grey: false,
};
const SUBTITLE: Style = Style {
    font: Font::Regular,
    size: 9,
    drop: 9_000,
    lead: 12_000,
    grey: true,
};
const HEADING: Style = Style {
    font: Font::Bold,
    size: 11,
    drop: 11_000,
    lead: 15_000,
    grey: false,
};
const BODY: Style = Style {
    font: Font::Regular,
    size: 9,
    drop: 9_000,
    lead: 12_000,
    grey: false,
};

/// Cells share one baseline; checksums are set a point smaller in Courier, so 64 digits fit.
fn cell_style(font: Font) -> Style {
    Style {
        font,
        size: if font == Font::Mono { 7 } else { 8 },
        drop: 8_000,
        lead: CELL_LEAD,
        grey: false,
    }
}

/// The files of a dataset's export package that hold the exact text of a report.
const DATASET_EXACT_TEXT: &str = "manifest.json, issues.csv and audit.jsonl in the package";

/// The note the report opens with when some characters could not be shown, naming where the exact
/// text is (lostNote).
pub fn lost_note(lost: usize, exact_text: Option<&str>) -> String {
    format!(
        "{lost} character{} outside the character set of the standard PDF fonts and shown as ?. \
         {} hold the exact text.",
        if lost == 1 { " is" } else { "s are" },
        exact_text.unwrap_or(DATASET_EXACT_TEXT)
    )
}

struct Pages {
    pages: Vec<Page>,
    y: i64,
}

impl Pages {
    fn new_page(&mut self) {
        self.pages.push(Page::default());
        self.y = TOP;
    }

    fn fits(&self, height: i64) -> bool {
        self.y - height >= BOTTOM
    }

    fn push(&mut self, item: Item) {
        if let Some(page) = self.pages.last_mut() {
            page.items.push(item);
        }
    }

    fn put(&mut self, text: &str, style: Style, x: i64) {
        if !text.is_empty() {
            let y = self.y - style.drop;
            self.push(Item::Text {
                font: style.font,
                size: style.size,
                x,
                y,
                grey: style.grey,
                text: text.to_string(),
            });
        }
    }

    fn lines(&mut self, text: &str, style: Style) {
        for line in wrap_text(text, style.font, style.size, CONTENT_WIDTH) {
            if !self.fits(style.lead) {
                self.new_page();
            }
            self.put(&line, style, MARGIN);
            self.y -= style.lead;
        }
    }

    fn head(&mut self, table: &Table, xs: &[i64], head_lines: &[Vec<String>]) {
        if !table.header {
            return;
        }
        let n = head_lines.iter().map(Vec::len).max().unwrap_or(0);
        for k in 0..n {
            for (j, lines) in head_lines.iter().enumerate() {
                let text = lines.get(k).cloned().unwrap_or_default();
                self.put(&text, cell_style(Font::Bold), xs[j]);
            }
            self.y -= CELL_LEAD;
        }
        self.y -= 1_000;
        let y = self.y;
        self.push(Item::Rule {
            x1: MARGIN,
            y1: y,
            x2: MARGIN + CONTENT_WIDTH,
            y2: y,
        });
        self.y -= 3_000;
    }
}

/// Sets the document on pages (layoutReport). Text is fitted to the fonts first, and counted.
pub fn layout_report(doc: &Doc) -> Layout {
    let mut lost = 0;
    let mut fit = |text: &str| -> String {
        let (t, n) = pdf_text(text);
        lost += n;
        t
    };
    let title = fit(&doc.title);
    let subtitle: Vec<String> = doc.subtitle.iter().map(|s| fit(s)).collect();
    let notes: Vec<String> = doc.notes.iter().map(|s| fit(s)).collect();
    let footer = fit(&doc.footer);
    let sections: Vec<Section> = doc
        .sections
        .iter()
        .map(|s| Section {
            heading: fit(&s.heading),
            paragraphs: s.paragraphs.iter().map(|p| fit(p)).collect(),
            table: s.table.as_ref().map(|t| Table {
                columns: t
                    .columns
                    .iter()
                    .map(|c| Column {
                        title: fit(&c.title),
                        ..c.clone()
                    })
                    .collect(),
                header: t.header,
                rows: t
                    .rows
                    .iter()
                    .map(|r| {
                        (0..t.columns.len())
                            .map(|j| fit(r.get(j).map_or("", String::as_str)))
                            .collect()
                    })
                    .collect(),
                empty: fit(&t.empty),
            }),
        })
        .collect();
    let opening: Vec<String> = if lost > 0 {
        std::iter::once(lost_note(lost, doc.exact_text.as_deref()))
            .chain(notes)
            .collect()
    } else {
        notes
    };

    let mut p = Pages {
        pages: Vec::new(),
        y: 0,
    };
    p.new_page();
    p.lines(&title, TITLE);
    p.y -= 4_000;
    for s in &subtitle {
        p.lines(s, SUBTITLE);
    }
    for note in &opening {
        p.y -= PARAGRAPH_GAP * 2;
        p.lines(note, BODY);
    }
    for section in &sections {
        // A heading stays on the page of the first two lines that follow it.
        if p.fits(SECTION_GAP + HEADING.lead + 2 * CELL_LEAD) {
            p.y -= SECTION_GAP;
        } else {
            p.new_page();
        }
        p.put(&section.heading, HEADING, MARGIN);
        p.y -= HEADING.lead;
        for para in &section.paragraphs {
            p.lines(para, BODY);
            p.y -= PARAGRAPH_GAP;
        }
        let Some(table) = &section.table else {
            continue;
        };
        if table.rows.is_empty() {
            p.lines(&table.empty, BODY);
            p.y -= PARAGRAPH_GAP;
            continue;
        }
        let mut xs = Vec::new();
        let mut x = MARGIN;
        for c in &table.columns {
            xs.push(x);
            x += c.width;
        }
        let head_lines: Vec<Vec<String>> = table
            .columns
            .iter()
            .map(|c| wrap_text(&c.title, Font::Bold, 8, c.width - GAP))
            .collect();
        let head_height = if table.header {
            head_lines.iter().map(Vec::len).max().unwrap_or(0) as i64 * CELL_LEAD + 4_000
        } else {
            0
        };
        if !p.fits(head_height + CELL_LEAD) {
            p.new_page();
        }
        p.head(table, &xs, &head_lines);
        for row in &table.rows {
            let cells: Vec<Vec<String>> = table
                .columns
                .iter()
                .enumerate()
                .map(|(j, c)| {
                    wrap_text(
                        row.get(j).map_or("", String::as_str),
                        c.font,
                        cell_style(c.font).size,
                        c.width - GAP,
                    )
                })
                .collect();
            let n = cells.iter().map(Vec::len).max().unwrap_or(0);
            for k in 0..n {
                if !p.fits(CELL_LEAD) {
                    p.new_page();
                    p.head(table, &xs, &head_lines);
                }
                for (j, c) in table.columns.iter().enumerate() {
                    let text = cells[j].get(k).cloned().unwrap_or_default();
                    p.put(&text, cell_style(c.font), xs[j]);
                }
                p.y -= CELL_LEAD;
            }
            p.y -= ROW_GAP;
        }
    }

    let count = p.pages.len();
    for (i, page) in p.pages.iter_mut().enumerate() {
        let label = format!("Page {} of {count}", i + 1);
        if !footer.is_empty() {
            page.items.push(Item::Text {
                font: Font::Regular,
                size: 7,
                x: MARGIN,
                y: FOOTER_BASELINE,
                grey: true,
                text: footer.clone(),
            });
        }
        let x = MARGIN + CONTENT_WIDTH - text_width(&label, Font::Regular, 7);
        page.items.push(Item::Text {
            font: Font::Regular,
            size: 7,
            x,
            y: FOOTER_BASELINE,
            grey: true,
            text: label,
        });
    }
    Layout {
        pages: p.pages,
        info: doc.info.clone(),
    }
}

// ---------------------------------------------------------------------------------------------
// The writer (writer.ts)

/// A length in thousandths of a point as PDF writes it: 56000 → 56, 785890 → 785.89.
pub fn pdf_number(milli: i64) -> String {
    let sign = if milli < 0 { "-" } else { "" };
    let a = milli.abs();
    let (whole, frac) = (a / 1000, a % 1000);
    if frac == 0 {
        return format!("{sign}{whole}");
    }
    let digits = format!("{frac:03}");
    format!("{sign}{whole}.{}", digits.trim_end_matches('0'))
}

/// A literal string of WinAnsiEncoding bytes, with anything outside printable ASCII escaped.
fn literal(text: &str) -> String {
    let mut out = String::from("(");
    for ch in text.chars() {
        let b = win_ansi_byte(ch as u32).unwrap_or(0x3f);
        match b {
            0x28 | 0x29 | 0x5c => {
                out.push('\\');
                out.push(b as char);
            }
            0x20..=0x7e => out.push(b as char),
            _ => out.push_str(&format!("\\{b:03o}")),
        }
    }
    out.push(')');
    out
}

/// Text in a hexadecimal UTF-16BE string with its byte-order mark, as document information takes it.
fn utf16(text: &str) -> String {
    let mut out = String::from("<FEFF");
    for u in text.encode_utf16() {
        out.push_str(&format!("{u:04X}"));
    }
    out.push('>');
    out
}

/// 2026-12-01T10:20:30.123Z → D:20261201102030Z
pub fn pdf_date(iso: &str) -> String {
    let d = |from: usize, to: usize| iso.get(from..to).unwrap_or("");
    format!(
        "D:{}{}{}{}{}{}Z",
        d(0, 4),
        d(5, 7),
        d(8, 10),
        d(11, 13),
        d(14, 16),
        d(17, 19)
    )
}

fn content(items: &[Item]) -> String {
    let mut out = String::new();
    for item in items {
        match item {
            Item::Rule { x1, y1, x2, y2 } => out.push_str(&format!(
                "0.7 G 0.5 w {} {} m {} {} l S\n",
                pdf_number(*x1),
                pdf_number(*y1),
                pdf_number(*x2),
                pdf_number(*y2)
            )),
            Item::Text {
                font,
                size,
                x,
                y,
                grey,
                text,
            } => out.push_str(&format!(
                "{} g BT /{} {size} Tf {} {} Td {} Tj ET\n",
                if *grey { "0.4" } else { "0" },
                font.resource(),
                pdf_number(*x),
                pdf_number(*y),
                literal(text)
            )),
        }
    }
    out
}

fn info_dictionary(info: &Info) -> String {
    let date = format!("({})", pdf_date(&info.created));
    format!(
        "<< /Title {} /Author {} /Subject {} /Creator {} /Producer {} /CreationDate {date} /ModDate {date} >>",
        utf16(&info.title),
        utf16(&info.author),
        utf16(&info.subject),
        utf16(&info.creator),
        utf16(&info.creator)
    )
}

/// Writes a laid-out report as a PDF 1.7 file (writePdf).
pub fn write_pdf(layout: &Layout) -> Vec<u8> {
    let page_object = |i: usize| 7 + 2 * i;
    let kids: Vec<String> = (0..layout.pages.len())
        .map(|i| format!("{} 0 R", page_object(i)))
        .collect();
    let mut bodies: Vec<String> = vec![
        "<< /Type /Catalog /Pages 2 0 R /Lang (en) /ViewerPreferences << /DisplayDocTitle true >> >>"
            .into(),
        format!(
            "<< /Type /Pages /Kids [{}] /Count {} >>",
            kids.join(" "),
            layout.pages.len()
        ),
    ];
    bodies.extend(FONTS.iter().map(|f| {
        format!(
            "<< /Type /Font /Subtype /Type1 /BaseFont /{} /Encoding /WinAnsiEncoding >>",
            f.base_font()
        )
    }));
    bodies.push(info_dictionary(&layout.info));
    let fonts: Vec<String> = FONTS
        .iter()
        .enumerate()
        .map(|(i, f)| format!("/{} {} 0 R", f.resource(), 3 + i))
        .collect();
    let fonts = fonts.join(" ");
    let media = format!(
        "[0 0 {} {}]",
        pdf_number(PAGE_WIDTH),
        pdf_number(PAGE_HEIGHT)
    );
    for (i, page) in layout.pages.iter().enumerate() {
        let stream = content(&page.items);
        bodies.push(format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox {media} /Resources << /Font << {fonts} >> >> /Contents {} 0 R >>",
            page_object(i) + 1
        ));
        bodies.push(format!(
            "<< /Length {} >>\nstream\n{stream}endstream",
            stream.len()
        ));
    }
    // Everything after the header's binary marker is ASCII, so string lengths are byte counts.
    let mut out: Vec<u8> = b"%PDF-1.7\n%".to_vec();
    out.extend([0xe2, 0xe3, 0xcf, 0xd3, 0x0a]);
    let mut offsets = Vec::with_capacity(bodies.len());
    for (i, body) in bodies.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n{body}\nendobj\n", i + 1).into_bytes());
    }
    let xref_at = out.len();
    let id = sha256_hex(&out)[..32].to_string();
    let mut tail = format!("xref\n0 {}\n0000000000 65535 f \n", bodies.len() + 1);
    for o in offsets {
        tail.push_str(&format!("{o:010} 00000 n \n"));
    }
    tail.push_str(&format!(
        "trailer\n<< /Size {} /Root 1 0 R /Info 6 0 R /ID [<{id}> <{id}>] >>\nstartxref\n{xref_at}\n%%EOF\n",
        bodies.len() + 1
    ));
    out.extend(tail.into_bytes());
    out
}

// ---------------------------------------------------------------------------------------------
// The reader (reader.ts): a separate code path from the writer, for the read-back. It handles
// what the report holds, a classic cross-reference table, uncompressed streams and literal or
// hexadecimal strings, and refuses anything else.

/// A text the content stream shows: its standard font, size and place in thousandths of a point.
#[derive(Clone, Debug, PartialEq)]
pub struct ReadText {
    pub font: String,
    pub size: i64,
    pub x: i64,
    pub y: i64,
    pub text: String,
}

#[derive(Clone, Debug)]
pub struct ReadPage {
    /// In thousandths of a point.
    pub media_box: Vec<i64>,
    pub texts: Vec<ReadText>,
    /// Each font resource the page names: its base font and encoding.
    pub fonts: BTreeMap<String, (String, String)>,
}

#[derive(Clone, Debug)]
pub struct ReadPdf {
    pub version: String,
    pub pages: Vec<ReadPage>,
    /// The document information, decoded.
    pub info: BTreeMap<String, String>,
}

#[derive(Clone, Debug)]
enum V {
    Null,
    Bool,
    Num(f64),
    Name(String),
    Ref(usize),
    Str(Vec<u8>),
    Arr(Vec<V>),
    Dict(BTreeMap<String, V>),
}

impl V {
    fn name(&self) -> Option<&str> {
        match self {
            V::Name(n) => Some(n),
            _ => None,
        }
    }
}

fn is_white(b: u8) -> bool {
    matches!(b, 0x00 | 0x09 | 0x0a | 0x0c | 0x0d | 0x20)
}

fn is_delimiter(b: u8) -> bool {
    matches!(
        b,
        b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%'
    )
}

struct Lexer<'a> {
    s: &'a [u8],
    pos: usize,
}

type R<T> = std::result::Result<T, String>;

impl Lexer<'_> {
    fn skip(&mut self) {
        loop {
            while self.pos < self.s.len() && is_white(self.s[self.pos]) {
                self.pos += 1;
            }
            if self.s.get(self.pos) != Some(&b'%') {
                return;
            }
            while self.pos < self.s.len() && self.s[self.pos] != b'\n' && self.s[self.pos] != b'\r'
            {
                self.pos += 1;
            }
        }
    }

    /// A run of regular characters: a number, keyword or operator.
    fn word(&mut self) -> String {
        self.skip();
        let start = self.pos;
        while self.pos < self.s.len()
            && !is_white(self.s[self.pos])
            && !is_delimiter(self.s[self.pos])
        {
            self.pos += 1;
        }
        String::from_utf8_lossy(&self.s[start..self.pos]).into_owned()
    }

    fn expect(&mut self, word: &str) -> R<()> {
        let at = self.pos;
        let got = self.word();
        if got != word {
            return Err(format!(
                "Expected \"{word}\" at byte {at}, found \"{}\".",
                got.chars().take(20).collect::<String>()
            ));
        }
        Ok(())
    }

    fn value(&mut self) -> R<V> {
        self.skip();
        let Some(&c) = self.s.get(self.pos) else {
            return Err("The file ends inside an object.".into());
        };
        match c {
            b'/' => {
                self.pos += 1;
                let mut name = Vec::new();
                while self.pos < self.s.len()
                    && !is_white(self.s[self.pos])
                    && !is_delimiter(self.s[self.pos])
                {
                    if self.s[self.pos] == b'#' && self.pos + 2 < self.s.len() {
                        let hex = std::str::from_utf8(&self.s[self.pos + 1..self.pos + 3])
                            .unwrap_or("3f");
                        name.push(u8::from_str_radix(hex, 16).unwrap_or(b'?'));
                        self.pos += 3;
                    } else {
                        name.push(self.s[self.pos]);
                        self.pos += 1;
                    }
                }
                Ok(V::Name(String::from_utf8_lossy(&name).into_owned()))
            }
            b'<' if self.s.get(self.pos + 1) == Some(&b'<') => {
                self.pos += 2;
                let mut dict = BTreeMap::new();
                loop {
                    self.skip();
                    if self.s[self.pos..].starts_with(b">>") {
                        self.pos += 2;
                        return Ok(V::Dict(dict));
                    }
                    let at = self.pos;
                    let V::Name(key) = self.value()? else {
                        return Err(format!("A dictionary key at byte {at} is not a name."));
                    };
                    let value = self.value()?;
                    dict.insert(key, value);
                }
            }
            b'<' => {
                let end = self.s[self.pos..]
                    .iter()
                    .position(|&b| b == b'>')
                    .ok_or("A hexadecimal string has no end.")?
                    + self.pos;
                let hex: Vec<u8> = self.s[self.pos + 1..end]
                    .iter()
                    .copied()
                    .filter(|b| !is_white(*b))
                    .collect();
                self.pos = end + 1;
                let mut bytes = Vec::new();
                for pair in hex.chunks(2) {
                    let mut digits = String::from_utf8_lossy(pair).into_owned();
                    if digits.len() == 1 {
                        digits.push('0');
                    }
                    bytes.push(
                        u8::from_str_radix(&digits, 16)
                            .map_err(|_| "A hexadecimal string holds a non-hex digit.")?,
                    );
                }
                Ok(V::Str(bytes))
            }
            b'(' => Ok(V::Str(self.literal()?)),
            b'[' => {
                self.pos += 1;
                let mut items = Vec::new();
                loop {
                    self.skip();
                    if self.s.get(self.pos) == Some(&b']') {
                        self.pos += 1;
                        return Ok(V::Arr(items));
                    }
                    items.push(self.value()?);
                }
            }
            _ => {
                let w = self.word();
                match w.as_str() {
                    "true" | "false" => return Ok(V::Bool),
                    "null" => return Ok(V::Null),
                    _ => {}
                }
                let numeric = !w.is_empty()
                    && w.trim_start_matches(['+', '-'])
                        .chars()
                        .all(|c| c.is_ascii_digit() || c == '.')
                    && w.chars().filter(|c| *c == '.').count() <= 1
                    && w.chars().any(|c| c.is_ascii_digit());
                if !numeric {
                    return Err(format!(
                        "Unexpected \"{}\" at byte {}.",
                        w.chars().take(20).collect::<String>(),
                        self.pos
                    ));
                }
                // An object number, generation and R make a reference.
                if w.chars().all(|c| c.is_ascii_digit()) {
                    let back = self.pos;
                    let generation = self.word();
                    if !generation.is_empty()
                        && generation.chars().all(|c| c.is_ascii_digit())
                        && self.word() == "R"
                    {
                        return Ok(V::Ref(w.parse().unwrap_or(0)));
                    }
                    self.pos = back;
                }
                w.parse::<f64>()
                    .map(V::Num)
                    .map_err(|_| format!("Unexpected \"{w}\"."))
            }
        }
    }

    fn literal(&mut self) -> R<Vec<u8>> {
        self.pos += 1;
        let mut bytes = Vec::new();
        let mut depth = 0;
        loop {
            let Some(&c) = self.s.get(self.pos) else {
                return Err("A string has no end.".into());
            };
            self.pos += 1;
            if c == b')' && depth == 0 {
                return Ok(bytes);
            }
            if c == b'(' {
                depth += 1;
            }
            if c == b')' {
                depth -= 1;
            }
            if c != b'\\' {
                bytes.push(c);
                continue;
            }
            let Some(&e) = self.s.get(self.pos) else {
                return Err("A string has no end.".into());
            };
            self.pos += 1;
            match e {
                b'n' => bytes.push(10),
                b'r' => bytes.push(13),
                b't' => bytes.push(9),
                b'b' => bytes.push(8),
                b'f' => bytes.push(12),
                b'(' | b')' | b'\\' => bytes.push(e),
                b'0'..=b'7' => {
                    let mut oct = u32::from(e - b'0');
                    let mut digits = 1;
                    while digits < 3 && matches!(self.s.get(self.pos), Some(b'0'..=b'7')) {
                        oct = oct * 8 + u32::from(self.s[self.pos] - b'0');
                        self.pos += 1;
                        digits += 1;
                    }
                    bytes.push((oct & 0xff) as u8);
                }
                b'\r' => {
                    if self.s.get(self.pos) == Some(&b'\n') {
                        self.pos += 1;
                    }
                }
                b'\n' => {}
                other => bytes.push(other),
            }
        }
    }
}

/// A string's text: UTF-16BE after a byte-order mark where `utf16` allows it, else WinAnsiEncoding.
fn decode_text(v: Option<&V>, utf16: bool) -> String {
    let Some(V::Str(b)) = v else {
        return String::new();
    };
    if utf16 && b.len() >= 2 && b[0] == 0xfe && b[1] == 0xff {
        let units: Vec<u16> = b[2..]
            .chunks(2)
            .filter(|p| p.len() == 2)
            .map(|p| (u16::from(p[0]) << 8) | u16::from(p[1]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    b.iter().map(|&x| win_ansi_char(x).unwrap_or('?')).collect()
}

struct Objects<'a> {
    s: &'a [u8],
    offsets: BTreeMap<usize, usize>,
    read: BTreeMap<usize, (V, Option<Vec<u8>>)>,
}

impl Objects<'_> {
    fn object(&mut self, n: usize) -> R<(V, Option<Vec<u8>>)> {
        if let Some(known) = self.read.get(&n) {
            return Ok(known.clone());
        }
        let at = *self
            .offsets
            .get(&n)
            .ok_or_else(|| format!("Object {n} is not in the cross-reference table."))?;
        let mut o = Lexer { s: self.s, pos: at };
        if o.word() != n.to_string() || o.word() != "0" || o.word() != "obj" {
            return Err(format!(
                "Object {n} is not where the cross-reference table puts it."
            ));
        }
        let value = o.value()?;
        let mut next = Lexer {
            s: self.s,
            pos: o.pos,
        };
        let mut stream = None;
        if next.word() == "stream" {
            let mut start = next.pos;
            if self.s.get(start) == Some(&b'\r') {
                start += 1;
            }
            if self.s.get(start) != Some(&b'\n') {
                return Err(format!(
                    "The stream of object {n} does not start on a new line."
                ));
            }
            start += 1;
            let length = match &value {
                V::Dict(d) => match d.get("Length") {
                    Some(V::Num(l)) if *l >= 0.0 && l.fract() == 0.0 => *l as usize,
                    _ => return Err(format!("The stream of object {n} has no direct length.")),
                },
                _ => return Err(format!("Object {n} is not a dictionary.")),
            };
            let end = start + length;
            if end > self.s.len() {
                return Err(format!(
                    "The stream of object {n} runs past the end of the file."
                ));
            }
            stream = Some(self.s[start..end].to_vec());
            let mut after = Lexer {
                s: self.s,
                pos: end,
            };
            after.expect("endstream")?;
        }
        self.read.insert(n, (value.clone(), stream.clone()));
        Ok((value, stream))
    }

    fn resolve(&mut self, v: Option<&V>) -> R<V> {
        match v {
            Some(V::Ref(n)) => Ok(self.object(*n)?.0),
            Some(other) => Ok(other.clone()),
            None => Ok(V::Null),
        }
    }
}

fn dict(v: V, what: &str) -> R<BTreeMap<String, V>> {
    match v {
        V::Dict(d) => Ok(d),
        _ => Err(format!("{what} is not a dictionary.")),
    }
}

/// Reads a PDF as the export read-back needs it (readPdf).
pub fn read_pdf(bytes: &[u8]) -> R<ReadPdf> {
    let s = bytes;
    let version = (s.starts_with(b"%PDF-")
        && s.len() >= 8
        && s[5].is_ascii_digit()
        && s[6] == b'.'
        && s[7].is_ascii_digit())
    .then(|| String::from_utf8_lossy(&s[5..8]).into_owned())
    .ok_or("The file does not start with a PDF header.")?;
    let tail = s
        .windows(9)
        .rposition(|w| w == b"startxref")
        .ok_or("The file has no startxref and %%EOF.")?;
    let rest = String::from_utf8_lossy(&s[tail..]);
    if !rest.trim_end().ends_with("%%EOF") {
        return Err("The file has no startxref and %%EOF.".into());
    }
    let mut lex = Lexer { s, pos: tail + 9 };
    let xref_at: usize = lex
        .word()
        .parse()
        .map_err(|_| "startxref does not point at a cross-reference table.")?;
    if !s.get(xref_at..).is_some_and(|t| t.starts_with(b"xref")) {
        return Err("startxref does not point at a cross-reference table.".into());
    }
    lex.pos = xref_at + 4;
    let first = lex.word();
    let count: usize = lex.word().parse().unwrap_or(0);
    if first != "0" || count < 1 {
        return Err("The cross-reference table is not one section starting at object 0.".into());
    }
    lex.skip();
    let mut offsets = BTreeMap::new();
    for n in 0..count {
        let entry = s
            .get(lex.pos..lex.pos + 20)
            .ok_or_else(|| format!("Cross-reference entry {n} is malformed."))?;
        let well_formed = entry[..10].iter().all(u8::is_ascii_digit)
            && entry[10] == b' '
            && entry[11..16].iter().all(u8::is_ascii_digit)
            && entry[16] == b' '
            && (entry[17] == b'n' || entry[17] == b'f')
            && matches!(&entry[18..20], b" \n" | b"\r\n" | b" \r");
        if !well_formed {
            return Err(format!("Cross-reference entry {n} is malformed."));
        }
        if entry[17] == b'n' {
            let offset: usize = String::from_utf8_lossy(&entry[..10]).parse().unwrap_or(0);
            offsets.insert(n, offset);
        }
        lex.pos += 20;
    }
    lex.expect("trailer")?;
    let trailer = dict(lex.value()?, "The trailer")?;
    let mut objects = Objects {
        s,
        offsets: offsets.clone(),
        read: BTreeMap::new(),
    };
    // Every object the table lists must be where it says.
    for n in offsets.keys() {
        objects.object(*n)?;
    }

    let mut info = BTreeMap::new();
    if let V::Dict(d) = objects.resolve(trailer.get("Info"))? {
        for (k, v) in &d {
            info.insert(k.clone(), decode_text(Some(v), true));
        }
    }
    let catalog = dict(objects.resolve(trailer.get("Root"))?, "The catalog")?;
    if catalog.get("Type").and_then(V::name) != Some("Catalog") {
        return Err("The root object is not a catalog.".into());
    }
    let tree = dict(objects.resolve(catalog.get("Pages"))?, "The page tree")?;
    let mut pages = Vec::new();
    walk(&mut objects, &tree, 0, &mut pages)?;
    let declared = tree.get("Count");
    if !matches!(declared, Some(V::Num(n)) if *n == pages.len() as f64) {
        let shown = match declared {
            Some(V::Num(n)) => format!("{n}"),
            _ => "no".into(),
        };
        return Err(format!(
            "The page tree counts {shown} pages but holds {}.",
            pages.len()
        ));
    }
    Ok(ReadPdf {
        version,
        pages,
        info,
    })
}

fn walk(
    objects: &mut Objects,
    node: &BTreeMap<String, V>,
    depth: usize,
    pages: &mut Vec<ReadPage>,
) -> R<()> {
    if depth > 32 {
        return Err("The page tree is too deep.".into());
    }
    if node.get("Type").and_then(V::name) == Some("Pages") {
        let V::Arr(kids) = objects.resolve(node.get("Kids"))? else {
            return Err("A page tree node has no kids.".into());
        };
        for k in &kids {
            let child = dict(objects.resolve(Some(k))?, "A page")?;
            walk(objects, &child, depth + 1, pages)?;
        }
        return Ok(());
    }
    if node.get("Type").and_then(V::name) != Some("Page") {
        return Err("A page tree leaf is not a page.".into());
    }
    let media_box = match objects.resolve(node.get("MediaBox"))? {
        V::Arr(a) => a
            .iter()
            .map(|v| match v {
                V::Num(n) => (n * 1000.0).round() as i64,
                _ => 0,
            })
            .collect(),
        _ => Vec::new(),
    };
    let resources = dict(
        objects.resolve(node.get("Resources"))?,
        "A page's resources",
    )?;
    let font_dict = dict(objects.resolve(resources.get("Font"))?, "A page's fonts")?;
    let mut fonts = BTreeMap::new();
    for (name, r) in &font_dict {
        let f = dict(objects.resolve(Some(r))?, &format!("Font {name}"))?;
        let base = f
            .get("BaseFont")
            .and_then(V::name)
            .unwrap_or("")
            .to_string();
        let encoding = f
            .get("Encoding")
            .and_then(V::name)
            .unwrap_or("")
            .to_string();
        fonts.insert(name.clone(), (base, encoding));
    }
    let contents = match node.get("Contents") {
        Some(V::Ref(n)) => *n,
        _ => return Err("A page's contents are not a stream.".into()),
    };
    let stream = objects
        .object(contents)?
        .1
        .ok_or("A page's contents are not a stream.")?;
    let texts = page_text(&stream, &fonts)?;
    pages.push(ReadPage {
        media_box,
        texts,
        fonts,
    });
    Ok(())
}

/// The text a content stream shows, in the order it shows it, with font, size and position.
fn page_text(stream: &[u8], fonts: &BTreeMap<String, (String, String)>) -> R<Vec<ReadText>> {
    let mut lex = Lexer { s: stream, pos: 0 };
    let mut out = Vec::new();
    let mut operands: Vec<V> = Vec::new();
    let (mut font, mut size, mut x, mut y) = (String::new(), 0, 0, 0);
    let number = |v: Option<&V>| match v {
        Some(V::Num(n)) => (n * 1000.0).round() as i64,
        _ => 0,
    };
    loop {
        lex.skip();
        let Some(&c) = stream.get(lex.pos) else {
            return Ok(out);
        };
        if matches!(
            c,
            b'/' | b'(' | b'<' | b'[' | b'+' | b'-' | b'.' | b'0'..=b'9'
        ) {
            operands.push(lex.value()?);
            continue;
        }
        let op = lex.word();
        if op.is_empty() {
            return Err(format!("Unexpected \"{}\" in a content stream.", c as char));
        }
        let n = operands.len();
        match op.as_str() {
            "BT" => {
                x = 0;
                y = 0;
            }
            "Tf" if n >= 2 => {
                font = operands[n - 2]
                    .name()
                    .and_then(|name| fonts.get(name))
                    .map(|(base, _)| base.clone())
                    .unwrap_or_default();
                size = number(operands.get(n - 1));
            }
            "Td" if n >= 2 => {
                x += number(operands.get(n - 2));
                y += number(operands.get(n - 1));
            }
            "Tj" => out.push(ReadText {
                font: font.clone(),
                size,
                x,
                y,
                text: decode_text(operands.last(), false),
            }),
            _ => {}
        }
        operands.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOLDEN_DOC: &str = include_str!("../../../src/formats/pdf/__fixtures__/report-doc.json");
    const GOLDEN_PDF: &[u8] =
        include_bytes!("../../../src/formats/pdf/__fixtures__/report-doc.pdf");

    fn golden() -> Doc {
        Doc::from_json(&serde_json::from_str(GOLDEN_DOC).expect("the golden document is JSON"))
            .expect("the golden document is a report document")
    }

    #[test]
    fn maps_characters_to_win_ansi_and_back() {
        assert_eq!(win_ansi_byte(0x41), Some(0x41));
        assert_eq!(win_ansi_byte(0xe9), Some(0xe9));
        assert_eq!(win_ansi_byte(0x20ac), Some(0x80));
        assert_eq!(win_ansi_byte(0x2014), Some(0x97));
        assert_eq!(win_ansi_byte(0xa0), None);
        assert_eq!(win_ansi_byte(0x3b4), None);
        assert_eq!(win_ansi_char(0x80), Some('€'));
        assert_eq!(win_ansi_char(0x9b), Some('›'));
        assert_eq!(win_ansi_char(0x81), None);
    }

    #[test]
    fn fits_text_to_the_fonts_as_the_typescript_engine_does() {
        let t = |s: &str| pdf_text(s);
        assert_eq!(t("  a\t\nb\u{a0} c\u{2009}d  "), ("a b c d".into(), 0));
        assert_eq!(
            t("Cafe\u{301} soft\u{ad}hyphen"),
            ("Café softhyphen".into(), 0)
        );
        assert_eq!(
            t("x ≤ 5 → y − 1 ≠ z ≥ 0"),
            ("x <= 5 -> y - 1 != z >= 0".into(), 0)
        );
        assert_eq!(t("CO₂ and C₁₀H₂₂"), ("CO2 and C10H22".into(), 0));
        assert_eq!(
            t("CO² in Δ°C, Ωmega, 北海"),
            ("CO² in ?°C, ?mega, ??".into(), 4)
        );
        assert_eq!(t(""), (String::new(), 0));
    }

    #[test]
    fn measures_and_wraps_text() {
        assert_eq!(
            text_width("Hello", Font::Regular, 10),
            (722 + 556 + 222 + 222 + 556) * 10
        );
        assert_eq!(
            text_width("Hello", Font::Bold, 10),
            (722 + 556 + 278 + 278 + 611) * 10
        );
        assert_eq!(text_width("€", Font::Regular, 1), 556);
        let width = text_width("aaaa bbbb", Font::Regular, 10);
        assert_eq!(
            wrap_text("aaaa bbbb cccc", Font::Regular, 10, width),
            ["aaaa bbbb", "cccc"]
        );
        assert_eq!(
            wrap_text("abcdefghij", Font::Mono, 10, 6000 * 4),
            ["abcd", "efgh", "ij"]
        );
        assert_eq!(
            wrap_text("x abcdefghij", Font::Mono, 10, 6000 * 4),
            ["x", "abcd", "efgh", "ij"]
        );
        assert_eq!(wrap_text("", Font::Regular, 8, 1000), [""]);
    }

    #[test]
    fn writes_lengths_and_dates_as_pdf_does() {
        let n: Vec<String> = [56_000, 785_890, 595_276, -1_500, 0, 7]
            .map(pdf_number)
            .to_vec();
        assert_eq!(n, ["56", "785.89", "595.276", "-1.5", "0", "0.007"]);
        assert_eq!(pdf_date("2026-12-01T10:20:30.123Z"), "D:20261201102030Z");
    }

    #[test]
    fn writes_the_golden_file_byte_for_byte() {
        let bytes = write_pdf(&layout_report(&golden()));
        assert!(
            bytes == GOLDEN_PDF,
            "the native writer differs from the golden file"
        );
    }

    #[test]
    fn reads_back_every_line_as_laid_out() {
        let layout = layout_report(&golden());
        // The note on the characters the fonts lack opens the report, after the title and subtitle.
        let noted = layout.pages[0].items.iter().any(
            |i| matches!(i, Item::Text { text, .. } if text.starts_with("3 characters are outside")),
        );
        assert!(noted);
        let read = read_pdf(&write_pdf(&layout)).expect("the file reads");
        assert_eq!(read.version, "1.7");
        assert_eq!(
            read.info["Title"],
            "Data report: Øresund – North Sea wells 2026"
        );
        assert_eq!(read.info["CreationDate"], "D:20261201102030Z");
        assert_eq!(read.pages.len(), layout.pages.len());
        for (page, laid) in read.pages.iter().zip(&layout.pages) {
            assert_eq!(page.media_box, [0, 0, PAGE_WIDTH, PAGE_HEIGHT]);
            assert_eq!(
                page.fonts["F3"],
                ("Courier".to_string(), "WinAnsiEncoding".to_string())
            );
            let expected: Vec<ReadText> = laid
                .items
                .iter()
                .filter_map(|i| match i {
                    Item::Text {
                        font,
                        size,
                        x,
                        y,
                        text,
                        ..
                    } => Some(ReadText {
                        font: font.base_font().into(),
                        size: size * 1000,
                        x: *x,
                        y: *y,
                        text: text.clone(),
                    }),
                    Item::Rule { .. } => None,
                })
                .collect();
            assert_eq!(page.texts, expected);
        }
    }

    #[test]
    fn refuses_a_file_that_is_not_a_well_formed_pdf() {
        let bytes = write_pdf(&layout_report(&golden()));
        let text: String = bytes.iter().map(|&b| b as char).collect();
        let bad = |s: String| -> Vec<u8> { s.chars().map(|c| c as u32 as u8).collect() };
        assert!(read_pdf(&bytes[..bytes.len() - 40]).is_err());
        let header = read_pdf(&bad(text.replacen("%PDF-1.7", "%PFD-1.7", 1))).unwrap_err();
        assert!(header.contains("PDF header"), "{header}");
        let moved = read_pdf(&bad(text.replacen("2 0 obj", "2 1 obj", 1))).unwrap_err();
        assert!(moved.contains("Object 2 is not where"), "{moved}");
        let count = read_pdf(&bad(text.replacen("/Count 3", "/Count 9", 1))).unwrap_err();
        assert_eq!(count, "The page tree counts 9 pages but holds 3.");
    }
}
