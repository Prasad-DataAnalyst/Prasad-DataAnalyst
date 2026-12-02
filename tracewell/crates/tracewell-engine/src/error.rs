//! Engine errors as the protocol carries them: a code, what happened, and how to fix it (UI-07).
//! A message written with `tx!` also carries its English template and values, so the interface can
//! translate it (UI-09, SAD decision D-29).

use serde_json::{Value, json};

/// A message as the engine wrote it: the English text and, when it was written with `tx!`, its
/// template with numbered placeholders ({0}, {1}…) and the values that fill them, as text.
#[derive(Debug, Clone)]
pub struct Text {
    pub text: String,
    pub template: Option<String>,
    pub values: Vec<String>,
}

impl Text {
    /// The text `format!` would write for `fmt` and `args`, with its numbered template. Only `{}`
    /// placeholders are read; `{{` and `}}` are literal braces.
    pub fn numbered(fmt: &str, args: &[&dyn std::fmt::Display]) -> Text {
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
                    let value = args.get(i).map(|a| a.to_string()).unwrap_or_default();
                    text.push_str(&value);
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

    fn json(&self) -> Option<Value> {
        self.template
            .as_ref()
            .map(|t| json!({ "template": t, "values": self.values }))
    }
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
        $crate::error::Text::numbered($fmt, &[$(&$arg as &dyn std::fmt::Display),*])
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
        assert_eq!(t.values, vec!["d1".to_string(), "5".to_string()]);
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
}
