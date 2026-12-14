//! The Power BI and Tableau profile (SAD decision D-41), as the TypeScript bi.ts writes it and
//! bi-readback.ts reads it back: data.csv in the forms both tools read without mistyping,
//! fields.csv with each column's type in each tool, and data.pq, a Power Query script that loads
//! data.csv with those types. Both engines write the same bytes. Read-back reads the three files
//! with readers apart from the writers: the CSV reader for data.csv, a record splitter for the
//! field list, and a reader of the Power Query M language for the script.

use crate::canonical::canonical_number;
use crate::digest::Cell;
use crate::error::{Result, Text};
use crate::export::{
    CsvForms, Expected, ExportInput, OutColumn, check, csv_bytes, read_back_csv, retype_text,
    write_csv,
};
use crate::parse::Kind;
use crate::time::iso_from_millis;
use crate::tx;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::AtomicBool;

/// The files of the profile, data.csv first.
pub const FILES: [&str; 3] = ["data.csv", "fields.csv", "data.pq"];
/// The columns of fields.csv.
pub const FIELDS_HEADER: [&str; 7] = [
    "Column",
    "Name",
    "Unit",
    "Type",
    "Power BI type",
    "Tableau type",
    "Geographic role",
];
/// Where the script looks for data.csv until the user sets the folder they extracted it to.
pub const FOLDER: &str = "C:\\Tracewell\\export\\";
const BOM: &[u8] = b"\xef\xbb\xbf";

/// What a logical type is in Power BI, in Tableau and in a Power Query type step (BI_TYPES).
fn types(kind: Kind) -> (&'static str, &'static str, &'static str) {
    match kind {
        // A geometry is its GeoJSON text, which neither tool reads as a shape.
        Kind::String | Kind::Geometry => ("Text", "String", "type text"),
        Kind::Integer => ("Whole number", "Number (whole)", "Int64.Type"),
        Kind::Number => ("Decimal number", "Number (decimal)", "type number"),
        Kind::Boolean => ("True/false", "Boolean", "type logical"),
        Kind::Date => ("Date", "Date", "type date"),
        Kind::DateTime => ("Date/time", "Date & Time", "type datetime"),
    }
}

/// A column as the profile writes it: its header in data.csv and what fields.csv says of it.
pub struct BiColumn {
    pub header: String,
    pub name: String,
    pub unit: Option<String>,
    pub typ: String,
    pub kind: Kind,
    /// The role Power BI (data category) and Tableau (geographic role) give a coordinate column.
    pub role: &'static str,
}

/// 'Rate (m3/d)'; a date-time's header says its values are in UTC, unless its name already
/// does (biHeader).
pub fn header(name: &str, unit: Option<&str>, kind: Kind) -> String {
    if let Some(u) = unit {
        return format!("{name} ({u})");
    }
    let lower = name.to_ascii_lowercase();
    if kind == Kind::DateTime && !lower.ends_with("utc") && !lower.ends_with("utc)") {
        return format!("{name} (UTC)");
    }
    name.to_string()
}

/// The columns at these places among the output columns (biColumns).
pub fn columns(all: &[OutColumn], cols: &[usize]) -> Vec<BiColumn> {
    cols.iter()
        .map(|&j| {
            let c = &all[j];
            BiColumn {
                header: header(&c.name, c.unit.as_deref(), c.kind),
                name: c.name.clone(),
                unit: c.unit.clone(),
                typ: c.typ.clone(),
                kind: c.kind,
                role: match c.role.as_str() {
                    "latitude" => "Latitude",
                    "longitude" => "Longitude",
                    _ => "",
                },
            }
        })
        .collect()
}

/// Two headers Power BI would take for one column, since it does not tell upper from lower case
/// in the names of a table's columns (biHeaderProblem).
pub fn refusal(all: &[OutColumn]) -> Option<(Text, Text)> {
    let bi = columns(all, &(0..all.len()).collect::<Vec<_>>());
    let mut seen: HashMap<String, usize> = HashMap::new();
    for (j, c) in bi.iter().enumerate() {
        let key = c.header.to_lowercase();
        if let Some(&k) = seen.get(&key) {
            return Some((
                tx!(
                    "The columns {} and {} would both be headed {} in Power BI, which does not tell upper from lower case in column names.",
                    bi[k].name,
                    c.name,
                    c.header
                ),
                tx!("Rename one of the two columns, or export as CSV."),
            ));
        }
        seen.insert(key, j);
    }
    None
}

/// A number's shortest round-trip digits in positional form, never in exponent form (positional).
pub fn positional(x: f64) -> String {
    let text = canonical_number(x);
    let Some(e) = text.find('e') else {
        return text;
    };
    let sign = if text.starts_with('-') { "-" } else { "" };
    let mantissa = &text[sign.len()..e];
    let exponent: i64 = text[e + 1..].parse().unwrap_or(0);
    let (digits, point) = match mantissa.find('.') {
        Some(p) => (format!("{}{}", &mantissa[..p], &mantissa[p + 1..]), p),
        None => (mantissa.to_string(), mantissa.len()),
    };
    // `whole` digits lie before the decimal point.
    let whole = point as i64 + exponent;
    let n = digits.len() as i64;
    if whole <= 0 {
        format!("{sign}0.{}{digits}", "0".repeat((-whole) as usize))
    } else if whole >= n {
        format!("{sign}{digits}{}", "0".repeat((whole - n) as usize))
    } else {
        let w = whole as usize;
        format!("{sign}{}.{}", &digits[..w], &digits[w..])
    }
}

/// A decimal number with a decimal point, 12 as 12.0 (biDecimal).
pub fn decimal(x: f64) -> String {
    let p = positional(x);
    if p.contains('.') { p } else { format!("{p}.0") }
}

/// A UTC date-time without its offset: '2026-03-02 14:00:00', milliseconds when there are any
/// (biDateTime).
pub fn datetime(iso: &str) -> String {
    if !crate::export::is_datetime_text(iso) {
        return iso.to_string();
    }
    let ms = &iso[19..23];
    format!(
        "{} {}{}",
        &iso[..10],
        &iso[11..19],
        if ms == ".000" { "" } else { ms }
    )
}

/// The text data.csv holds for a cell of a column of this kind (biText).
pub fn text(cell: Cell, kind: Kind) -> String {
    match cell.exportable() {
        Cell::Null => String::new(),
        Cell::Num(x) if kind == Kind::Number => decimal(x),
        Cell::Num(x) => positional(x),
        Cell::DateTime(ms) => datetime(&iso_from_millis(ms)),
        other => other.text(),
    }
}

/// The rows of fields.csv, one per column of data.csv, in its order (biFieldRows).
fn field_rows(columns: &[BiColumn]) -> Vec<Vec<String>> {
    columns
        .iter()
        .map(|c| {
            let (power_bi, tableau, _) = types(c.kind);
            vec![
                c.header.clone(),
                c.name.clone(),
                c.unit.clone().unwrap_or_default(),
                c.typ.clone(),
                power_bi.into(),
                tableau.into(),
                c.role.into(),
            ]
        })
        .collect()
}

/// A text literal of the Power Query M language (mText).
pub fn m_text(s: &str) -> String {
    let mut out = String::from("\"");
    let chars: Vec<char> = s.chars().collect();
    for (i, &ch) in chars.iter().enumerate() {
        let cp = ch as u32;
        match ch {
            '"' => out.push_str("\"\""),
            '#' if chars.get(i + 1) == Some(&'(') => out.push_str("#(#)"),
            '\r' => out.push_str("#(cr)"),
            '\n' => out.push_str("#(lf)"),
            '\t' => out.push_str("#(tab)"),
            _ if cp < 0x20 || (0x7f..=0x9f).contains(&cp) || cp == 0x2028 || cp == 0x2029 => {
                out.push_str(&format!("#({cp:04X})"));
            }
            _ => out.push(ch),
        }
    }
    out.push('"');
    out
}

/// The Power Query script (powerQuery).
pub fn power_query(columns: &[BiColumn]) -> String {
    let mut lines: Vec<String> = [
        "// Power Query (M) script written by Tracewell: it loads data.csv with the type of every column.",
        "// Power BI Desktop: Get data > Blank query > Advanced editor. Excel: Data > Get Data >",
        "// From Other Sources > Blank Query > Advanced Editor. Paste this script there, set Folder to",
        "// the folder that holds data.csv, ending in a backslash, and choose Done.",
        "let",
    ]
    .map(String::from)
    .to_vec();
    lines.push(format!("    Folder = {},", m_text(FOLDER)));
    lines.push(format!(
        "    Source = Csv.Document(File.Contents(Folder & \"data.csv\"), [Delimiter = \",\", Columns = {}, Encoding = 65001, QuoteStyle = QuoteStyle.Csv]),",
        columns.len()
    ));
    lines.extend(
        [
            "    Headers = Table.PromoteHeaders(Source, [PromoteAllScalars = true]),",
            "    Typed = Table.TransformColumnTypes(",
            "        Headers,",
            "        {",
        ]
        .map(String::from),
    );
    for (i, c) in columns.iter().enumerate() {
        lines.push(format!(
            "            {{{}, {}}}{}",
            m_text(&c.header),
            types(c.kind).2,
            if i + 1 < columns.len() { "," } else { "" }
        ));
    }
    lines.extend(
        [
            "        },",
            "        \"en-US\"",
            "    )",
            "in",
            "    Typed",
            "",
        ]
        .map(String::from),
    );
    lines.join("\r\n")
}

fn with_bom(bytes: &[u8]) -> Vec<u8> {
    let mut out = BOM.to_vec();
    out.extend_from_slice(bytes);
    out
}

/// Writes data.csv, fields.csv and data.pq into `dir`.
pub fn write(
    conn: &duckdb::Connection,
    input: &ExportInput,
    cols: &[usize],
    dir: &Path,
    cancel: &AtomicBool,
) -> Result<()> {
    let bi = columns(&input.columns, cols);
    let headers: Vec<String> = bi.iter().map(|c| c.header.clone()).collect();
    write_csv(
        conn,
        input,
        cols,
        &dir.join("data.csv"),
        cancel,
        CsvForms::Bi { headers: &headers },
    )?;
    let head: Vec<String> = FIELDS_HEADER.map(String::from).to_vec();
    std::fs::write(
        dir.join("fields.csv"),
        with_bom(&csv_bytes(&head, &field_rows(&bi))),
    )?;
    std::fs::write(dir.join("data.pq"), with_bom(power_query(&bi).as_bytes()))?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Read-back (bi-readback.ts)

fn all_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

/// ^-?(?:0|[1-9]\d*)$
fn is_whole(t: &str) -> bool {
    let t = t.strip_prefix('-').unwrap_or(t);
    t == "0" || (all_digits(t) && !t.starts_with('0'))
}

/// ^-?(?:0|[1-9]\d*)\.\d+$
fn is_decimal(t: &str) -> bool {
    match t.split_once('.') {
        Some((int, frac)) => is_whole(int) && all_digits(frac),
        None => false,
    }
}

/// Re-types a field of data.csv by the column's kind; None when it is not in the profile's form
/// (retypeBi).
pub(crate) fn retype(text: &str, kind: Kind) -> Option<Cell> {
    if text.is_empty() {
        return Some(Cell::Null);
    }
    match kind {
        Kind::Number => is_decimal(text)
            .then(|| text.parse().ok().map(Cell::Num))
            .flatten(),
        Kind::Integer => is_whole(text)
            .then(|| text.parse().ok().map(Cell::Num))
            .flatten(),
        Kind::DateTime => {
            let b = text.as_bytes();
            let date = text.get(..10)?;
            let time = text.get(11..19)?;
            let ms = text.get(19..).unwrap_or("");
            let time_ok = time.len() == 8
                && time.as_bytes()[2] == b':'
                && time.as_bytes()[5] == b':'
                && [0..2, 3..5, 6..8]
                    .iter()
                    .all(|r| all_digits(&time[r.clone()]));
            let ms_ok =
                ms.is_empty() || (ms.len() == 4 && ms.starts_with('.') && all_digits(&ms[1..]));
            (b.get(10) == Some(&b' ') && crate::export::is_date_text(date) && time_ok && ms_ok)
                .then(|| {
                    Cell::DateTimeText(format!(
                        "{date}T{time}{}Z",
                        if ms.is_empty() { ".000" } else { ms }
                    ))
                })
        }
        other => retype_text(text, other),
    }
}

/// The text after a byte-order mark, and whether there was one; None when it is not UTF-8.
fn bom_text(bytes: &[u8]) -> Option<(String, bool)> {
    let text = std::str::from_utf8(bytes).ok()?;
    Some(match text.strip_prefix('\u{feff}') {
        Some(rest) => (rest.to_string(), true),
        None => (text.to_string(), false),
    })
}

fn quoted(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_default()
}

fn fields_check(bytes: Option<Vec<u8>>, file: &str, columns: &[BiColumn]) -> Value {
    let fail = |detail: String| check("RB-BI-FIELDS", false, detail, Some(file));
    let Some(bytes) = bytes else {
        return fail("The package has no field list.".into());
    };
    let Some((text, bom)) = bom_text(&bytes) else {
        return fail("The field list is not valid UTF-8.".into());
    };
    if !bom {
        return fail("The field list has no byte-order mark.".into());
    }
    let records = crate::shapefile::csv_records(&text);
    let head = records.first().cloned().unwrap_or_default();
    if head != FIELDS_HEADER {
        return fail(format!("The field list's header reads {}.", json!(head)));
    }
    let rows = &records[1..];
    if rows.len() != columns.len() {
        return fail(format!(
            "The field list has {} rows; data.csv has {} columns.",
            rows.len(),
            columns.len()
        ));
    }
    let want = field_rows(columns);
    for (i, (got, want)) in rows.iter().zip(&want).enumerate() {
        if got != want {
            return fail(format!(
                "Row {} of the field list reads {} instead of {}.",
                i + 1,
                json!(got),
                json!(want)
            ));
        }
    }
    check(
        "RB-BI-FIELDS",
        true,
        format!(
            "The field list gives the {} columns of data.csv in order, each with its name, unit, type, its types in Power BI and Tableau and its geographic role.",
            columns.len()
        ),
        Some(file),
    )
}

/// A token of the script (Power Query M language specification, lexical structure).
#[derive(Clone, Copy, PartialEq)]
enum TokenKind {
    Text,
    Name,
    Number,
    Punct,
}

impl TokenKind {
    fn label(self) -> &'static str {
        match self {
            TokenKind::Text => "a text literal",
            TokenKind::Name => "a name",
            TokenKind::Number => "a number",
            TokenKind::Punct => "punctuation",
        }
    }
}

struct Token {
    kind: TokenKind,
    value: String,
}

/// Whitespace as the language has it: the space separators, tabs, form feed and the line ends.
fn is_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{85}' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}'
    )
}

fn is_line_end(c: char) -> bool {
    matches!(c, '\r' | '\n' | '\u{85}' | '\u{2028}' | '\u{2029}')
}

/// The value of a text literal's escape sequence: the list between '#(' and ')'.
fn escape_value(list: &str) -> std::result::Result<String, String> {
    let mut out = String::new();
    for e in list.split(',') {
        match e {
            "cr" => out.push('\r'),
            "lf" => out.push('\n'),
            "tab" => out.push('\t'),
            "#" => out.push('#'),
            _ => {
                let hex =
                    (e.len() == 4 || e.len() == 8) && e.bytes().all(|b| b.is_ascii_hexdigit());
                match hex
                    .then(|| u32::from_str_radix(e, 16).ok())
                    .flatten()
                    .and_then(char::from_u32)
                {
                    Some(c) => out.push(c),
                    None => {
                        return Err(format!(
                            "the escape #({list}) is not one the language defines"
                        ));
                    }
                }
            }
        }
    }
    Ok(out)
}

fn is_name_start(c: char) -> bool {
    c.is_ascii_alphabetic() || c == '_'
}

fn is_name_part(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn tokens(src: &str) -> std::result::Result<Vec<Token>, String> {
    let chars: Vec<char> = src.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    let starts = |i: usize, s: &str| {
        s.chars()
            .enumerate()
            .all(|(k, c)| chars.get(i + k) == Some(&c))
    };
    while i < chars.len() {
        let ch = chars[i];
        if is_space(ch) {
            i += 1;
        } else if starts(i, "//") {
            while i < chars.len() && !is_line_end(chars[i]) {
                i += 1;
            }
        } else if starts(i, "/*") {
            let mut j = i + 2;
            while j < chars.len() && !starts(j, "*/") {
                j += 1;
            }
            if j >= chars.len() {
                return Err("a comment is not closed".into());
            }
            i = j + 2;
        } else if ch == '"' {
            let mut value = String::new();
            i += 1;
            loop {
                let Some(&c) = chars.get(i) else {
                    return Err("a text literal is not closed".into());
                };
                if c == '"' {
                    if chars.get(i + 1) == Some(&'"') {
                        value.push('"');
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                if starts(i, "#(") {
                    let Some(end) = (i + 2..chars.len()).find(|&k| chars[k] == ')') else {
                        return Err("an escape sequence is not closed".into());
                    };
                    let list: String = chars[i + 2..end].iter().collect();
                    value.push_str(&escape_value(&list)?);
                    i = end + 1;
                    continue;
                }
                value.push(c);
                i += 1;
            }
            out.push(Token {
                kind: TokenKind::Text,
                value,
            });
        } else if "=,[]{}()&".contains(ch) {
            out.push(Token {
                kind: TokenKind::Punct,
                value: ch.to_string(),
            });
            i += 1;
        } else if is_name_start(ch) {
            let start = i;
            i += 1;
            while i < chars.len() && is_name_part(chars[i]) {
                i += 1;
            }
            // A dotted name goes on while a dot is followed by the start of another part.
            while i + 1 < chars.len() && chars[i] == '.' && is_name_start(chars[i + 1]) {
                i += 2;
                while i < chars.len() && is_name_part(chars[i]) {
                    i += 1;
                }
            }
            out.push(Token {
                kind: TokenKind::Name,
                value: chars[start..i].iter().collect(),
            });
        } else if ch.is_ascii_digit() {
            let start = i;
            while i < chars.len() && chars[i].is_ascii_digit() {
                i += 1;
            }
            out.push(Token {
                kind: TokenKind::Number,
                value: chars[start..i].iter().collect(),
            });
        } else {
            return Err(format!(
                "the character {} does not belong in the script",
                quoted(&ch.to_string())
            ));
        }
    }
    Ok(out)
}

/// What the script does, as its reader finds it.
struct ScriptRead {
    file: String,
    delimiter: String,
    columns: f64,
    encoding: f64,
    types: Vec<(String, String)>,
    culture: String,
}

struct Reader {
    tokens: Vec<Token>,
    k: usize,
}

impl Reader {
    fn here(&self) -> String {
        format!("token {} of {}", self.k + 1, self.tokens.len())
    }

    fn expect(
        &mut self,
        kind: TokenKind,
        value: Option<&str>,
    ) -> std::result::Result<String, String> {
        let Some(t) = self.tokens.get(self.k) else {
            self.k += 1;
            return Err("the script ends early".into());
        };
        if t.kind != kind || value.is_some_and(|v| t.value != v) {
            return Err(format!(
                "{} is {} where {} was expected",
                self.here(),
                quoted(&t.value),
                value.unwrap_or(kind.label())
            ));
        }
        self.k += 1;
        Ok(t.value.clone())
    }

    fn words(&mut self, values: &[&str]) -> std::result::Result<(), String> {
        for v in values {
            let kind = if v.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') {
                TokenKind::Name
            } else {
                TokenKind::Punct
            };
            self.expect(kind, Some(v))?;
        }
        Ok(())
    }

    fn peek(&self) -> Option<&str> {
        self.tokens.get(self.k).map(|t| t.value.as_str())
    }
}

/// Reads the script's steps in their order (readScript).
fn read_script(src: &str) -> std::result::Result<ScriptRead, String> {
    let mut r = Reader {
        tokens: tokens(src)?,
        k: 0,
    };
    let number = |text: String| text.parse::<f64>().unwrap_or(f64::NAN);
    r.words(&["let", "Folder", "="])?;
    r.expect(TokenKind::Text, None)?;
    r.words(&[
        ",",
        "Source",
        "=",
        "Csv.Document",
        "(",
        "File.Contents",
        "(",
        "Folder",
        "&",
    ])?;
    let file = r.expect(TokenKind::Text, None)?;
    r.words(&[")", ",", "[", "Delimiter", "="])?;
    let delimiter = r.expect(TokenKind::Text, None)?;
    r.words(&[",", "Columns", "="])?;
    let columns = number(r.expect(TokenKind::Number, None)?);
    r.words(&[",", "Encoding", "="])?;
    let encoding = number(r.expect(TokenKind::Number, None)?);
    r.words(&[",", "QuoteStyle", "=", "QuoteStyle.Csv", "]", ")", ","])?;
    r.words(&[
        "Headers",
        "=",
        "Table.PromoteHeaders",
        "(",
        "Source",
        ",",
        "[",
        "PromoteAllScalars",
        "=",
        "true",
        "]",
        ")",
        ",",
    ])?;
    r.words(&[
        "Typed",
        "=",
        "Table.TransformColumnTypes",
        "(",
        "Headers",
        ",",
        "{",
    ])?;
    let mut types = Vec::new();
    if r.peek() != Some("}") {
        loop {
            r.expect(TokenKind::Punct, Some("{"))?;
            let name = r.expect(TokenKind::Text, None)?;
            r.expect(TokenKind::Punct, Some(","))?;
            let head = r.expect(TokenKind::Name, None)?;
            let typ = if head == "type" {
                format!("type {}", r.expect(TokenKind::Name, None)?)
            } else {
                head
            };
            r.expect(TokenKind::Punct, Some("}"))?;
            types.push((name, typ));
            if r.peek() != Some(",") {
                break;
            }
            r.k += 1;
        }
    }
    r.words(&["}", ","])?;
    let culture = r.expect(TokenKind::Text, None)?;
    r.words(&[")", "in", "Typed"])?;
    if r.k != r.tokens.len() {
        return Err(format!("{} follows the end of the script", r.here()));
    }
    Ok(ScriptRead {
        file,
        delimiter,
        columns,
        encoding,
        types,
        culture,
    })
}

fn script_check(bytes: Option<Vec<u8>>, file: &str, columns: &[BiColumn]) -> Value {
    let fail = |detail: String| check("RB-BI-SCRIPT", false, detail, Some(file));
    let Some(bytes) = bytes else {
        return fail("The package has no Power Query script.".into());
    };
    let Some((text, bom)) = bom_text(&bytes) else {
        return fail("The script is not valid UTF-8.".into());
    };
    if !bom {
        return fail("The script has no byte-order mark.".into());
    }
    let read = match read_script(&text) {
        Ok(r) => r,
        Err(e) => {
            return fail(format!(
                "The script does not read as the Power Query script of the profile: {e}."
            ));
        }
    };
    if read.file != "data.csv" || read.delimiter != "," || read.encoding != 65001.0 {
        return fail(format!(
            "The script reads {} with the delimiter {} and the code page {}, not data.csv, \",\" and UTF-8 (65001).",
            quoted(&read.file),
            quoted(&read.delimiter),
            canonical_number(read.encoding)
        ));
    }
    let n = columns.len();
    if read.columns != n as f64 || read.types.len() != n {
        return fail(format!(
            "The script reads {} columns and types {}; data.csv has {n}.",
            canonical_number(read.columns),
            read.types.len()
        ));
    }
    for (i, (c, (name, typ))) in columns.iter().zip(&read.types).enumerate() {
        let want = types(c.kind).2;
        if *name != c.header || typ != want {
            return fail(format!(
                "The script gives {} the type {typ}, where column {} of data.csv is {} of the type {want}.",
                quoted(name),
                i + 1,
                quoted(&c.header)
            ));
        }
    }
    if read.culture != "en-US" {
        return fail(format!(
            "The script reads values as {} writes them, not en-US.",
            read.culture
        ));
    }
    check(
        "RB-BI-SCRIPT",
        true,
        format!(
            "The Power Query script reads data.csv as UTF-8 CSV and gives each of its {n} columns its type, in order, reading values as en-US writes them."
        ),
        Some(file),
    )
}

/// Reads the profile's three files back (readBi): `locate` gives where each file is, `file` the
/// name data.csv is reported under, with the prefix the other two take as well.
pub fn read_back(
    locate: &dyn Fn(&str) -> std::path::PathBuf,
    expected: &Expected,
    columns: &[BiColumn],
    threads: usize,
    file: &str,
) -> Result<Vec<Value>> {
    let prefix = file.strip_suffix("data.csv").unwrap_or("");
    let headers: Vec<String> = columns.iter().map(|c| c.header.clone()).collect();
    let data = locate("data.csv");
    let mut checks = if data.exists() {
        read_back_csv(
            &data,
            expected,
            file,
            threads,
            CsvForms::Bi { headers: &headers },
        )?
    } else {
        vec![check(
            "RB-OPEN",
            false,
            "The package has no data.csv.".into(),
            Some(file),
        )]
    };
    let read = |name: &str| std::fs::read(locate(name)).ok();
    checks.push(fields_check(
        read("fields.csv"),
        &format!("{prefix}fields.csv"),
        columns,
    ));
    checks.push(script_check(
        read("data.pq"),
        &format!("{prefix}data.pq"),
        columns,
    ));
    Ok(checks)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col(name: &str, unit: Option<&str>, kind: Kind, typ: &str, role: &str) -> OutColumn {
        OutColumn {
            id: name.into(),
            name: name.into(),
            unit: unit.map(String::from),
            typ: typ.into(),
            kind,
            role: role.into(),
        }
    }

    #[test]
    fn writes_decimals_with_a_point_and_never_an_exponent_as_bi_ts_does() {
        for (x, want) in [
            (12.0, "12.0"),
            (-3.0, "-3.0"),
            (-0.0, "0.0"),
            (0.1 + 0.2, "0.30000000000000004"),
            (1e-7, "0.0000001"),
            (-1.5e-7, "-0.00000015"),
            (1e21, "1000000000000000000000.0"),
            (1.2345e25, "12345000000000000000000000.0"),
            (123456789012345680000.0, "123456789012345680000.0"),
        ] {
            assert_eq!(decimal(x), want, "{x}");
            assert_eq!(
                retype(want, Kind::Number),
                Some(Cell::Num(x + 0.0)),
                "{want}"
            );
        }
        assert_eq!(decimal(5e-324), format!("0.{}5", "0".repeat(323)));
        assert_eq!(positional(-1e21), "-1000000000000000000000");
        assert_eq!(retype("12", Kind::Number), None);
        assert_eq!(retype("1e-7", Kind::Number), None);
        assert_eq!(retype("12.0", Kind::Integer), None);
        assert_eq!(retype("-0012", Kind::Integer), None);
    }

    #[test]
    fn reads_every_double_back_from_its_decimal_form() {
        let mut s: u64 = 0x2545_f491_4f6c_dd1d;
        for _ in 0..20_000 {
            s ^= s << 13;
            s ^= s >> 7;
            s ^= s << 17;
            let x = f64::from_bits(s);
            if !x.is_finite() {
                continue;
            }
            let back = retype(&decimal(x), Kind::Number);
            assert_eq!(back, Some(Cell::Num(x + 0.0)), "{x:e}");
        }
    }

    #[test]
    fn writes_date_times_in_utc_without_an_offset() {
        assert_eq!(datetime("2026-03-02T14:00:00.000Z"), "2026-03-02 14:00:00");
        assert_eq!(
            datetime("2026-03-02T14:00:00.120Z"),
            "2026-03-02 14:00:00.120"
        );
        assert_eq!(
            retype("2026-03-02 14:00:00", Kind::DateTime),
            Some(Cell::DateTimeText("2026-03-02T14:00:00.000Z".into()))
        );
        assert_eq!(
            retype("2026-03-02 14:00:00.120", Kind::DateTime),
            Some(Cell::DateTimeText("2026-03-02T14:00:00.120Z".into()))
        );
        assert_eq!(retype("2026-03-02T14:00:00.000Z", Kind::DateTime), None);
        assert_eq!(retype("2026-03-02 14:00:00.12", Kind::DateTime), None);
    }

    #[test]
    fn heads_columns_and_refuses_headers_power_bi_takes_for_one() {
        assert_eq!(
            header("Pressure", Some("psia"), Kind::Number),
            "Pressure (psia)"
        );
        assert_eq!(
            header("reading time", None, Kind::DateTime),
            "reading time (UTC)"
        );
        assert_eq!(header("Time UTC", None, Kind::DateTime), "Time UTC");
        assert_eq!(header("time (utc)", None, Kind::DateTime), "time (utc)");
        let clash = [
            col("Rate", None, Kind::Number, "number", "measure"),
            col("rate", None, Kind::Number, "number", "measure"),
        ];
        let (reason, fix) = refusal(&clash).expect("a refusal");
        assert_eq!(
            reason.text,
            "The columns Rate and rate would both be headed rate in Power BI, which does not tell upper from lower case in column names."
        );
        assert_eq!(fix.text, "Rename one of the two columns, or export as CSV.");
        let unit = [
            col("A (m3)", None, Kind::Number, "number", "measure"),
            col("A", Some("m3"), Kind::Number, "number", "measure"),
        ];
        assert!(refusal(&unit).is_some());
        assert!(refusal(&unit[1..]).is_none());
    }

    #[test]
    fn writes_m_text_literals_and_reads_its_own_script_back() {
        assert_eq!(m_text("say \"hi\""), "\"say \"\"hi\"\"\"");
        assert_eq!(m_text("a#(b"), "\"a#(#)(b\"");
        assert_eq!(m_text("a#b"), "\"a#b\"");
        assert_eq!(
            m_text("one\r\ntwo\tthree"),
            "\"one#(cr)#(lf)two#(tab)three\""
        );
        assert_eq!(m_text("\u{1}\u{2028}é😀"), "\"#(0001)#(2028)é😀\"");
        let all = [
            col("say \"hi\" #(x)", None, Kind::String, "string", "text"),
            col(
                "two\nlines",
                Some("m3/d"),
                Kind::Number,
                "number",
                "measure",
            ),
            col("Choke", None, Kind::Integer, "integer", "measure"),
            col("when", None, Kind::DateTime, "datetime", "time"),
        ];
        let bi = columns(&all, &[0, 1, 2, 3]);
        let script = power_query(&bi);
        let read = read_script(&script).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(read.file, "data.csv");
        assert_eq!(
            read.types,
            [
                ("say \"hi\" #(x)".to_string(), "type text".to_string()),
                ("two\nlines (m3/d)".into(), "type number".into()),
                ("Choke".into(), "Int64.Type".into()),
                ("when (UTC)".into(), "type datetime".into()),
            ]
        );
        let ok = script_check(Some(with_bom(script.as_bytes())), "data.pq", &bi);
        assert_eq!(ok["ok"], true, "{ok}");
        let wrong = script.replace("{\"Choke\", Int64.Type}", "{\"Choke\", type number}");
        let failed = script_check(Some(with_bom(wrong.as_bytes())), "data.pq", &bi);
        assert_eq!(
            failed["detail"],
            "The script gives \"Choke\" the type type number, where column 3 of data.csv is \"Choke\" of the type Int64.Type."
        );
        let early = script.replace("in\r\n    Typed", "in\r\n    Headers");
        let failed = script_check(Some(with_bom(early.as_bytes())), "data.pq", &bi);
        assert!(
            failed["detail"]
                .as_str()
                .is_some_and(|d| d.contains("\"Headers\" where Typed was expected")),
            "{failed}"
        );
    }
}
