//! Engine errors as the protocol carries them: a code, what happened, and how to fix it (UI-07).
//! A message written with `tx!` also carries its English template and values, so the interface can
//! translate it (UI-09, SAD decision D-29).

use serde_json::{Value, json};

/// A message as the engine wrote it: the English text and, when it was written with `tx!`, its
/// template with numbered placeholders ({0}, {1}…) and the values that fill them.
#[derive(Debug, Clone)]
pub struct Text {
    pub text: String,
    pub template: Option<String>,
    pub values: Vec<TextValue>,
}

/// A value that fills a template's place: text as the engine wrote it, or a part written with
/// `tx!` itself (a predicate in a step's description, say), which the interface translates first.
#[derive(Debug, Clone, PartialEq)]
pub enum TextValue {
    Plain(String),
    Part(Box<Text>),
}

impl TextValue {
    /// The value's English.
    pub fn english(&self) -> &str {
        match self {
            TextValue::Plain(s) => s,
            TextValue::Part(t) => &t.text,
        }
    }

    fn json(&self) -> Value {
        match self {
            TextValue::Plain(s) => json!(s),
            TextValue::Part(t) => t.json().unwrap_or_else(|| json!(t.text)),
        }
    }
}

impl PartialEq for Text {
    fn eq(&self, other: &Self) -> bool {
        self.text == other.text && self.template == other.template && self.values == other.values
    }
}

/// What `tx!` takes for a value: anything it can write as text, or a `Text`, kept as a part.
pub trait TextArg {
    fn text_value(&self) -> TextValue;
}

impl<T: std::fmt::Display + ?Sized> TextArg for T {
    fn text_value(&self) -> TextValue {
        TextValue::Plain(self.to_string())
    }
}

impl TextArg for Text {
    fn text_value(&self) -> TextValue {
        if self.template.is_some() {
            TextValue::Part(Box::new(self.clone()))
        } else {
            TextValue::Plain(self.text.clone())
        }
    }
}

impl TextArg for &Text {
    fn text_value(&self) -> TextValue {
        (*self).text_value()
    }
}

impl Text {
    /// The text `format!` would write for `fmt` and `args`, with its numbered template. Only `{}`
    /// placeholders are read; `{{` and `}}` are literal braces.
    pub fn numbered(fmt: &str, args: Vec<TextValue>) -> Text {
        let mut args = args.into_iter();
        let mut text = String::new();
        let mut template = String::new();
        let mut values = Vec::new();
        let mut chars = fmt.chars().peekable();
        while let Some(c) = chars.next() {
            match c {
                '{' if chars.peek() == Some(&'{') => {
                    chars.next();
                    text.push('{');
                    template.push('{');
                }
                '}' if chars.peek() == Some(&'}') => {
                    chars.next();
                    text.push('}');
                    template.push('}');
                }
                '{' if chars.peek() == Some(&'}') => {
                    chars.next();
                    let i = values.len();
                    let value = args
                        .next()
                        .unwrap_or_else(|| TextValue::Plain(String::new()));
                    text.push_str(value.english());
                    template.push_str(&format!("{{{i}}}"));
                    values.push(value);
                }
                c => {
                    text.push(c);
                    template.push(c);
                }
            }
        }
        Text {
            text,
            template: Some(template),
            values,
        }
    }

    /// A message with no values, its text its own template.
    pub fn fixed(text: &str) -> Text {
        Text {
            text: text.to_string(),
            template: Some(text.to_string()),
            values: Vec::new(),
        }
    }

    /// A text that reads the same in every language, such as a workbook cell's reference: its own
    /// template's only value.
    pub fn verbatim(text: String) -> Text {
        Text {
            text: text.clone(),
            template: Some("{0}".to_string()),
            values: vec![TextValue::Plain(text)],
        }
    }

    /// The template and values as the protocol carries them beside the English (`EngineText`),
    /// or None for a text written without `tx!`.
    pub fn json(&self) -> Option<Value> {
        self.template.as_ref().map(|t| {
            json!({ "template": t, "values": self.values.iter().map(TextValue::json).collect::<Vec<_>>() })
        })
    }

    /// Puts the English text in `field` of `object` and, when it has them, its template and values
    /// beside it in `<field>Text` (`phase` and `phaseText`, `locator` and `locatorText`).
    pub fn put(&self, object: &mut Value, field: &str) {
        object[field] = json!(self.text);
        if let Some(t) = self.json() {
            object[format!("{field}Text")] = t;
        }
    }
}

/// Message parts joined as a list ("a, b and c"), each kept for translation (joinTexts); `word` is
/// "and" or "or".
pub fn join_texts(parts: &[Text], word: &str) -> Text {
    let Some(first) = parts.first() else {
        return Text::fixed("");
    };
    let mut joined = first.clone();
    for (i, part) in parts.iter().enumerate().skip(1) {
        joined = if i < parts.len() - 1 {
            crate::tx!("{}, {}", joined, part)
        } else if word == "or" {
            crate::tx!("{} or {}", joined, part)
        } else {
            crate::tx!("{} and {}", joined, part)
        };
    }
    joined
}

/// Message parts joined one after another ("a and b and c", or "a, b, c" with ", "), each kept for
/// translation (chainTexts); `joiner` is ", ", "; ", " and " or " or ", and a single part is itself.
pub fn chain_texts(parts: &[Text], joiner: &str) -> Text {
    let Some(first) = parts.first() else {
        return Text::fixed("");
    };
    let mut joined = first.clone();
    for part in &parts[1..] {
        joined = match joiner {
            " and " => crate::tx!("{} and {}", joined, part),
            " or " => crate::tx!("{} or {}", joined, part),
            "; " => crate::tx!("{}; {}", joined, part),
            _ => crate::tx!("{}, {}", joined, part),
        };
    }
    joined
}

/// An error's message as a part of another message: with its template when it has one (messageOf).
pub fn message_of(e: &EngineError) -> Text {
    e.message_text
        .as_deref()
        .cloned()
        .unwrap_or_else(|| Text::from(e.message.clone()))
}

/// A message written without `tx!`: its text, which the interface shows as it is.
impl From<String> for Text {
    fn from(text: String) -> Self {
        Text {
            text,
            template: None,
            values: Vec::new(),
        }
    }
}

impl From<&str> for Text {
    fn from(text: &str) -> Self {
        Text::from(text.to_string())
    }
}

impl From<&String> for Text {
    fn from(text: &String) -> Self {
        Text::from(text.clone())
    }
}

/// Writes an engine's message so the interface can translate it: `tx!("Dataset {} has no row {}.",
/// id, row)` gives that English text, the template "Dataset {0} has no row {1}." and the values as
/// text; `tx!(SOME_FIX)` marks a named constant's text as a template of its own.
#[macro_export]
macro_rules! tx {
    ($fmt:literal $(, $arg:expr)* $(,)?) => {
        $crate::error::Text::numbered($fmt, vec![$($crate::error::TextArg::text_value(&$arg)),*])
    };
    ($constant:ident) => {
        $crate::error::Text::fixed($constant)
    };
}

#[derive(Debug, Clone)]
pub struct EngineError {
    pub code: &'static str,
    pub message: String,
    pub fix: String,
    /// The templates of the message and fix, when they were written with `tx!`; boxed, so that a
    /// `Result` carrying an error stays small.
    pub message_text: Option<Box<Text>>,
    pub fix_text: Option<Box<Text>>,
}

impl EngineError {
    pub fn new(code: &'static str, message: impl Into<Text>, fix: impl Into<Text>) -> Self {
        let message: Text = message.into();
        let fix: Text = fix.into();
        EngineError {
            code,
            message: message.text.clone(),
            fix: fix.text.clone(),
            message_text: message.template.is_some().then(|| Box::new(message)),
            fix_text: fix.template.is_some().then(|| Box::new(fix)),
        }
    }

    pub fn invalid(message: impl Into<Text>, fix: impl Into<Text>) -> Self {
        Self::new("INVALID_INPUT", message, fix)
    }

    pub fn not_found(message: impl Into<Text>, fix: impl Into<Text>) -> Self {
        Self::new("NOT_FOUND", message, fix)
    }

    /// A protocol method or input this engine does not handle yet; the TypeScript engine does.
    pub fn unsupported(what: impl Into<String>) -> Self {
        Self::new(
            "PROTOCOL_MISMATCH",
            crate::tx!("The native engine does not support {} yet.", what.into()),
            crate::tx!(
                "Use the Lite engine for this operation until the native engine reaches parity (see docs/benchmarks.md)."
            ),
        )
    }

    pub fn internal(message: impl Into<Text>) -> Self {
        Self::new(
            "INTERNAL",
            message,
            crate::tx!(
                "Try the operation again. If it fails again, save the project and report the steps that led to this error."
            ),
        )
    }

    pub fn to_json(&self) -> Value {
        let mut v = json!({ "code": self.code, "message": self.message, "fix": self.fix });
        if let Some(t) = self.message_text.as_deref().and_then(Text::json) {
            v["messageText"] = t;
        }
        if let Some(t) = self.fix_text.as_deref().and_then(Text::json) {
            v["fixText"] = t;
        }
        v
    }
}

impl From<duckdb::Error> for EngineError {
    fn from(e: duckdb::Error) -> Self {
        EngineError::internal(crate::tx!("The data engine reported: {}", e))
    }
}

impl From<std::io::Error> for EngineError {
    fn from(e: std::io::Error) -> Self {
        EngineError::new(
            "NOT_FOUND",
            crate::tx!("A file could not be read or written: {}", e),
            crate::tx!("Check that the file exists and can be read."),
        )
    }
}

pub type Result<T> = std::result::Result<T, EngineError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tx_writes_the_text_and_its_numbered_template() {
        let id = "d1";
        let row = 5;
        let t = crate::tx!("Dataset {} has no row {}.", id, row);
        assert_eq!(t.text, "Dataset d1 has no row 5.");
        assert_eq!(t.template.as_deref(), Some("Dataset {0} has no row {1}."));
        assert_eq!(
            t.values,
            vec![
                TextValue::Plain("d1".to_string()),
                TextValue::Plain("5".to_string())
            ]
        );
        // Doubled braces are literal braces, and a message with no values is its own template.
        let braces = crate::tx!("Write {{a}} as {}.", "x");
        assert_eq!(braces.text, "Write {a} as x.");
        let plain = crate::tx!("Choose a column.");
        assert_eq!(plain.template.as_deref(), Some("Choose a column."));
        assert!(plain.values.is_empty());
        const SOME_FIX: &str = "Save the file again.";
        assert_eq!(
            crate::tx!(SOME_FIX).template.as_deref(),
            Some("Save the file again.")
        );
    }

    #[test]
    fn an_error_carries_its_templates_and_a_plain_text_none() {
        let e = EngineError::invalid(
            crate::tx!("Row {} is out of range.", 7),
            "Choose a shown row.",
        );
        let v = e.to_json();
        assert_eq!(v["message"], "Row 7 is out of range.");
        assert_eq!(v["messageText"]["template"], "Row {0} is out of range.");
        assert_eq!(v["messageText"]["values"][0], "7");
        assert!(v.get("fixText").is_none());
        assert_eq!(v["fix"], "Choose a shown row.");
    }

    #[test]
    fn a_text_written_with_tx_is_kept_as_a_part_of_another() {
        let column = "rate";
        let part = crate::tx!("{} is empty", column);
        let whole = crate::tx!("Keep rows where {}", part);
        assert_eq!(whole.text, "Keep rows where rate is empty");
        assert_eq!(whole.template.as_deref(), Some("Keep rows where {0}"));
        assert_eq!(
            whole.json().unwrap(),
            json!({ "template": "Keep rows where {0}", "values": [{ "template": "{0} is empty", "values": ["rate"] }] })
        );
        // A text written without tx! is a plain value.
        let plain = Text::from("as written");
        assert_eq!(
            crate::tx!("Shown {}", plain).json().unwrap()["values"][0],
            "as written"
        );
        let mut object = json!({});
        whole.put(&mut object, "description");
        assert_eq!(object["description"], "Keep rows where rate is empty");
        assert_eq!(object["descriptionText"]["template"], "Keep rows where {0}");
    }

    #[test]
    fn parts_are_joined_as_a_list_and_a_verbatim_text_is_its_own_value() {
        let kinds = [
            crate::tx!("lines"),
            crate::tx!("points"),
            crate::tx!("polygons"),
        ];
        assert_eq!(join_texts(&kinds[..1], "and").text, "lines");
        assert_eq!(join_texts(&kinds[..2], "and").text, "lines and points");
        let three = join_texts(&kinds, "or");
        assert_eq!(three.text, "lines, points or polygons");
        assert_eq!(
            three.json().unwrap(),
            json!({ "template": "{0} or {1}", "values": [
                { "template": "{0}, {1}", "values": [
                    { "template": "lines", "values": [] },
                    { "template": "points", "values": [] },
                ] },
                { "template": "polygons", "values": [] },
            ] })
        );
        assert_eq!(join_texts(&[], "and").text, "");
        let cell = Text::verbatim("Sheet1!C17".to_string());
        assert_eq!(cell.text, "Sheet1!C17");
        assert_eq!(
            cell.json().unwrap(),
            json!({ "template": "{0}", "values": ["Sheet1!C17"] })
        );
    }
}
