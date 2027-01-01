//! The parts that the PDF documents of every export are made of (export/pdf-parts.ts): headed
//! tables, and lists of facts.

use crate::pdf::{CONTENT_WIDTH, Column, Font, Section, Table};

pub fn column(title: &str, width: i64) -> Column {
    Column {
        title: title.into(),
        width,
        font: Font::Regular,
    }
}

/// A column of checksums, wide enough to hold each on one line.
pub fn checksum(title: &str) -> Column {
    Column {
        font: Font::Mono,
        ..column(title, 276_000)
    }
}

pub fn table(
    heading: &str,
    columns: Vec<Column>,
    rows: Vec<Vec<String>>,
    empty: &str,
    paragraphs: Vec<String>,
) -> Section {
    Section {
        heading: heading.into(),
        paragraphs,
        table: Some(Table {
            columns,
            header: true,
            rows,
            empty: empty.into(),
        }),
    }
}

/// An item and its value, for a list of facts.
pub fn row(item: &str, value: impl Into<String>) -> Vec<String> {
    vec![item.into(), value.into()]
}

/// Items and their values, without column titles.
pub fn item_table(heading: &str, rows: Vec<Vec<String>>) -> Section {
    let item = Column {
        font: Font::Bold,
        ..column("Item", 130_000)
    };
    Section {
        heading: heading.into(),
        paragraphs: Vec::new(),
        table: Some(Table {
            columns: vec![item, column("Value", CONTENT_WIDTH - 130_000)],
            header: false,
            rows,
            empty: String::new(),
        }),
    }
}
