//! Quality codes of readings (SAD decision D-49), a port of src/units/quality.ts: how the system
//! that recorded each reading judged it, as SCADA systems and OPC servers export it beside the
//! value.
//!
//!   - An OPC Data Access quality is a whole number from 0 to 255. Its two highest bits say
//!     whether the reading is good (11), uncertain (01) or bad (00); 10 is no quality. The four
//!     bits below them name a substatus, such as a communication failure, and the two lowest say
//!     whether the value is limited.
//!   - A quality word starts with Good, Uncertain or Bad, in any case, and goes on with nothing or
//!     with a character other than a lower-case letter: 'Good', 'BAD', 'BadCommunicationError',
//!     'Uncertain_LastUsableValue'. OPC UA names its status codes so, by their severity.
//!
//! Letters are compared in ASCII, so both engines read a code alike.

use crate::units::js_trim;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Level {
    Good,
    Uncertain,
    Bad,
}

/// The level an OPC DA quality gives, or None when the number is not one (opcQualityLevel).
pub fn opc_level(code: f64) -> Option<Level> {
    if !code.is_finite() || code.fract() != 0.0 || !(0.0..=255.0).contains(&code) {
        return None;
    }
    match (code as i64) >> 6 {
        3 => Some(Level::Good),
        1 => Some(Level::Uncertain),
        0 => Some(Level::Bad),
        _ => None,
    }
}

/// An OPC DA quality as the OPC specifications name it, or None when its substatus has no name
/// (opcQualityName).
pub fn opc_name(code: f64) -> Option<&'static str> {
    opc_level(code)?;
    Some(match (code as i64) & 0xFC {
        0x00 => "Bad",
        0x04 => "Bad: Configuration Error",
        0x08 => "Bad: Not Connected",
        0x0C => "Bad: Device Failure",
        0x10 => "Bad: Sensor Failure",
        0x14 => "Bad: Last Known Value",
        0x18 => "Bad: Comm Failure",
        0x1C => "Bad: Out of Service",
        0x20 => "Bad: Waiting for Initial Data",
        0x40 => "Uncertain",
        0x44 => "Uncertain: Last Usable Value",
        0x50 => "Uncertain: Sensor Not Accurate",
        0x54 => "Uncertain: Engineering Units Exceeded",
        0x58 => "Uncertain: Sub-Normal",
        0xC0 => "Good",
        0xD8 => "Good: Local Override",
        _ => return None,
    })
}

/// The level a quality word gives, or None when the text is not one (qualityWordLevel).
pub fn word_level(text: &str) -> Option<Level> {
    let t = js_trim(text);
    for (word, level) in [
        ("good", Level::Good),
        ("uncertain", Level::Uncertain),
        ("bad", Level::Bad),
    ] {
        let n = word.len();
        if t.len() < n || !t.as_bytes()[..n].eq_ignore_ascii_case(word.as_bytes()) {
            continue;
        }
        // The word's letters are ASCII, so the next character starts at byte n.
        return match t[n..].chars().next() {
            Some(c) if c.is_ascii_lowercase() => None,
            _ => Some(level),
        };
    }
    None
}

/// An OPC DA quality as a check shows it: its number, with its name when it has one (qualityText).
pub fn opc_text(code: f64) -> String {
    let text = crate::canonical::canonical_number(code);
    match opc_name(code) {
        Some(name) => format!("{text} ({name})"),
        None => text,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_opc_da_qualities() {
        let cases: [(f64, Option<Level>, Option<&str>); 9] = [
            (192.0, Some(Level::Good), Some("Good")),
            (216.0, Some(Level::Good), Some("Good: Local Override")),
            (
                68.0,
                Some(Level::Uncertain),
                Some("Uncertain: Last Usable Value"),
            ),
            (89.0, Some(Level::Uncertain), Some("Uncertain: Sub-Normal")),
            (24.0, Some(Level::Bad), Some("Bad: Comm Failure")),
            (36.0, Some(Level::Bad), None),
            (128.0, None, None),
            (256.0, None, None),
            (192.5, None, None),
        ];
        for (code, level, name) in cases {
            assert_eq!(opc_level(code), level, "{code}");
            assert_eq!(opc_name(code), name, "{code}");
        }
        assert_eq!(opc_level(-1.0), None);
        assert_eq!(opc_text(24.0), "24 (Bad: Comm Failure)");
        assert_eq!(opc_text(300.0), "300");
    }

    #[test]
    fn reads_quality_words() {
        for (text, level) in [
            ("Good", Some(Level::Good)),
            (" GOOD ", Some(Level::Good)),
            ("GoodLocalOverride", Some(Level::Good)),
            ("Uncertain_LastUsableValue", Some(Level::Uncertain)),
            ("BadCommunicationError", Some(Level::Bad)),
            ("Bad: Comm Failure", Some(Level::Bad)),
            ("Goodwill", None),
            ("badge", None),
            ("Uncertainty", None),
            ("OK", None),
            ("", None),
            ("G\u{f6}od", None),
        ] {
            assert_eq!(word_level(text), level, "{text}");
        }
    }
}
