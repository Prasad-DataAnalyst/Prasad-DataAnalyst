//! Canonical encodings and digests of SAD section 9.4 (normative): the same bytes as the
//! TypeScript engine and the Python oracle, so audit hashes and column digests agree across engines.

use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;

/// How a number as near to two shortest numbers is written.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Halves {
    /// With the even last digit, as ECMAScript and Python write it: the canonical text.
    Even,
    /// As the greater of the two, as builds before protocol 0.50 wrote it. Nothing is written so any
    /// more; the digests and the hashes that those builds saved are still recognised by it.
    Up,
}

/// ECMAScript Number.prototype.toString for a finite double, with -0 written as 0.
pub fn canonical_number(x: f64) -> String {
    let mut out = String::new();
    write_canonical_number(x, &mut out);
    out
}

/// Appends canonical_number(x) to `out`.
pub fn write_canonical_number(x: f64, out: &mut String) {
    write_number(x, Halves::Even, out);
}

/// Appends the text of `x` to `out`. Between 1e-6 and 1e21 ECMAScript writes fixed notation
/// with the shortest digits that round-trip, as Rust's Display does, so the common case needs no
/// exponent handling and no allocation.
pub fn write_number(x: f64, halves: Halves, out: &mut String) {
    use std::fmt::Write;
    let a = x.abs();
    if x == 0.0 {
        out.push('0');
    } else if (1e-6..1e21).contains(&a) {
        let from = out.len();
        let _ = write!(out, "{x}");
        // A double halfway between two numbers has at least 17 digits, and is written with 16.
        if halves == Halves::Even
            && out.len() - from > 16
            && let Some(point) = out[from..].find('.')
        {
            let last = out.len() - 1;
            take_even(x, (last - from - point) as i32, out, from, last);
        }
    } else {
        out.push_str(&scientific(x, halves));
    }
}

/// Settles a tie as ECMAScript and Python do: where a double is as near to two numbers as short,
/// Rust writes the greater, and they the one with the even last digit when it reads back as the
/// same double too. `text` holds `x` from `from` to its end, with its last digit, `decimals` places
/// after the point, at `last`.
fn take_even(x: f64, decimals: i32, text: &mut String, from: usize, last: usize) {
    let digit = text.as_bytes()[last];
    if digit % 2 == 0 || !halfway(x, decimals) {
        return;
    }
    let mut put = |digit: u8| {
        text.replace_range(last..=last, char::from(digit).encode_utf8(&mut [0; 1]));
        text[from..].parse() == Ok(x)
    };
    if !put(digit - 1) {
        put(digit);
    }
}

/// Whether `x` lies halfway between two numbers with `decimals` digits after the point: whether it
/// is an odd number over two to the power `decimals` + 1.
fn halfway(x: f64, decimals: i32) -> bool {
    let bits = x.to_bits();
    let fraction = bits & ((1 << 52) - 1);
    let (whole, power) = match ((bits >> 52) & 0x7ff) as i32 {
        0 => (fraction, -1074),
        biased => (fraction | (1 << 52), biased - 1075),
    };
    whole.trailing_zeros() as i32 + power == -(decimals + 1)
}

fn scientific(x: f64, halves: Halves) -> String {
    assert!(
        x.is_finite(),
        "a number without a canonical form reached the encoder"
    );
    if x == 0.0 {
        return "0".into();
    }
    let sign = if x < 0.0 { "-" } else { "" };
    // `{:e}` gives the shortest digits that round-trip, as ECMAScript requires.
    let mut sci = format!("{:e}", x.abs());
    let end = sci.find('e').expect("scientific notation");
    let exp: i32 = sci[end + 1..].parse().expect("exponent");
    if halves == Halves::Even {
        let decimals = sci[..end].find('.').map_or(0, |point| end - point - 1);
        take_even(x.abs(), decimals as i32 - exp, &mut sci, 0, end - 1);
    }
    let digits: String = sci[..end].chars().filter(|c| *c != '.').collect();
    let digits = digits.trim_end_matches('0');
    let digits = if digits.is_empty() { "0" } else { digits };
    let k = digits.len() as i32;
    let n = exp + 1; // value = 0.<digits> * 10^n
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let e = n - 1;
        let exponent = if e >= 0 {
            format!("+{e}")
        } else {
            format!("-{}", -e)
        };
        if k == 1 {
            format!("{digits}e{exponent}")
        } else {
            format!("{}.{}e{exponent}", &digits[..1], &digits[1..])
        }
    };
    format!("{sign}{body}")
}

/// Adds one to a string of decimal digits, which may grow by a digit (decimal.ts increment).
fn increment(digits: &str) -> String {
    let mut out: Vec<u8> = digits.bytes().collect();
    for i in (0..out.len()).rev() {
        if out[i] != b'9' {
            out[i] += 1;
            return String::from_utf8(out).expect("decimal digits");
        }
        out[i] = b'0';
    }
    format!("1{}", String::from_utf8(out).expect("decimal digits"))
}

/// `x` with `places` digits after the point, rounded half away from zero as its shortest decimal
/// form reads (decimalText, SAD decision D-40): 1.2345 is 1.235 to three places, though the double
/// nearest it lies below. Both engines write the shortest form alike, so they round alike. A value
/// that rounds to zero is written without a sign.
pub fn decimal_text(x: f64, places: usize) -> String {
    assert!(x.is_finite(), "decimal_text: a number that is not finite");
    let text = canonical_number(x.abs());
    let (mantissa, exponent) = match text.split_once('e') {
        Some((m, e)) => (m, e.parse::<i64>().expect("exponent")),
        None => (text.as_str(), 0),
    };
    let point = mantissa.find('.');
    let mut digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    // The value is 0.<digits> times ten to the power `whole`: `whole` digits lie before the point.
    let mut whole = point.unwrap_or(mantissa.len()) as i64 + exponent;
    while digits.len() > 1 && digits.starts_with('0') {
        digits.remove(0);
        whole -= 1;
    }
    let kept = whole + places as i64;
    if kept < 0 {
        digits.clear();
    } else if kept as usize >= digits.len() {
        while digits.len() < kept as usize {
            digits.push('0');
        }
    } else {
        let up = digits.as_bytes()[kept as usize] >= b'5';
        digits.truncate(kept as usize);
        if up {
            let next = increment(&digits);
            if next.len() > digits.len() {
                whole += 1;
            }
            digits = next;
        }
    }
    let zero = digits.bytes().all(|b| b == b'0');
    let (integer, fraction) = if zero {
        ("0".to_string(), "0".repeat(places))
    } else if whole > 0 {
        let w = whole as usize;
        (digits[..w].to_string(), digits[w..].to_string())
    } else {
        (
            "0".to_string(),
            format!("{}{digits}", "0".repeat((-whole) as usize)),
        )
    };
    let sign = if x < 0.0 && !zero { "-" } else { "" };
    if places > 0 {
        format!("{sign}{integer}.{fraction}")
    } else {
        format!("{sign}{integer}")
    }
}

/// A JSON string literal exactly as JavaScript's JSON.stringify writes it.
pub fn json_string(s: &str, out: &mut String) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

fn number_of(n: &serde_json::Number) -> f64 {
    n.as_f64().expect("a JSON number")
}

fn encode(v: &Value, halves: Halves, out: &mut String) {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => write_number(number_of(n), halves, out),
        Value::String(s) => json_string(s, out),
        Value::Array(items) => {
            out.push('[');
            for (i, x) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                encode(x, halves, out);
            }
            out.push(']');
        }
        Value::Object(o) => {
            // Keys in UTF-16 code unit order, as JavaScript's default sort compares them.
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (i, k) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                json_string(k, out);
                out.push(':');
                encode(&o[k], halves, out);
            }
            out.push('}');
        }
    }
}

/// Keys sorted by UTF-16 code unit, no whitespace, canonical numbers.
pub fn canonical_json(v: &Value) -> String {
    json_with(v, Halves::Even)
}

/// canonical_json with its numbers written as `halves` says.
pub fn json_with(v: &Value, halves: Halves) -> String {
    let mut out = String::new();
    encode(v, halves, &mut out);
    out
}

/// The canonical cell encoding: null, s:text, n:number, b:1/b:0, d:date, t:datetime, g:geometry.
#[cfg_attr(not(test), allow(dead_code))] // Column digests of exports use it next.
pub fn canonical_cell(v: &Value) -> String {
    match v {
        Value::Null => "\u{0}N".into(),
        Value::Bool(b) => {
            if *b {
                "b:1".into()
            } else {
                "b:0".into()
            }
        }
        Value::Number(n) => format!("n:{}", canonical_number(number_of(n))),
        Value::String(s) => format!("s:{s}"),
        Value::Object(o) if o.len() == 1 => {
            if let Some(Value::String(d)) = o.get("date") {
                format!("d:{d}")
            } else if let Some(Value::String(t)) = o.get("datetime") {
                format!("t:{t}")
            } else if let Some(g) = o.get("geometry") {
                format!("g:{}", canonical_json(g))
            } else {
                panic!("not a cell value")
            }
        }
        _ => panic!("not a cell value"),
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn write_js(v: &Value, out: &mut String) {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => write_canonical_number(n.as_f64().unwrap_or(0.0), out),
        Value::String(s) => json_string(s, out),
        Value::Array(items) => {
            out.push('[');
            for (i, x) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_js(x, out);
            }
            out.push(']');
        }
        Value::Object(o) => {
            out.push('{');
            for (i, (k, x)) in o.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                json_string(k, out);
                out.push(':');
                write_js(x, out);
            }
            out.push('}');
        }
    }
}

/// JSON text as JavaScript's JSON.stringify writes it: the members of an object in the order it
/// holds them, numbers as JavaScript writes them.
pub fn stringify(v: &Value) -> String {
    let mut s = String::new();
    write_js(v, &mut s);
    s
}

/// JavaScript's Math.round for a number that is not negative: a half rounds up.
pub fn js_round(x: f64) -> f64 {
    let whole = x.floor();
    if x - whole >= 0.5 { whole + 1.0 } else { whole }
}

/// A key that is an array index (a canonical integer below 2^32 - 1), which JavaScript lists first.
pub fn array_index(key: &str) -> Option<u32> {
    let b = key.as_bytes();
    if b.is_empty() || (b.len() > 1 && b[0] == b'0') || !b.iter().all(u8::is_ascii_digit) {
        return None;
    }
    key.parse::<u64>()
        .ok()
        .filter(|n| *n < u64::from(u32::MAX))
        .map(|n| n as u32)
}

/// A value as JavaScript reads its canonical JSON text back: the members of every object in
/// UTF-16 code unit order, with array indices first and in numeric order, and -0 as 0.
pub fn round_tripped(v: Value) -> Value {
    match v {
        Value::Number(n) if n.as_f64().is_some_and(|x| x == 0.0 && x.is_sign_negative()) => {
            json!(0)
        }
        Value::Array(items) => Value::Array(items.into_iter().map(round_tripped).collect()),
        Value::Object(o) => {
            let mut members: Vec<(String, Value)> = o.into_iter().collect();
            members.sort_by(|(a, _), (b, _)| match (array_index(a), array_index(b)) {
                (Some(x), Some(y)) => x.cmp(&y),
                (Some(_), None) => Ordering::Less,
                (None, Some(_)) => Ordering::Greater,
                (None, None) => a.encode_utf16().cmp(b.encode_utf16()),
            });
            Value::Object(
                members
                    .into_iter()
                    .map(|(k, v)| (k, round_tripped(v)))
                    .collect(),
            )
        }
        other => other,
    }
}

/// The members named in `order` first and in that order, then whatever else the object holds.
pub fn in_order(v: Value, order: &[&str]) -> Value {
    let Value::Object(o) = v else {
        return v;
    };
    let mut rest: Vec<(String, Value)> = o.into_iter().collect();
    let mut out = Map::new();
    for name in order {
        if let Some(at) = rest.iter().position(|(k, _)| k == name) {
            let (k, v) = rest.remove(at);
            out.insert(k, v);
        }
    }
    out.extend(rest);
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    #[test]
    fn decimal_text_rounds_the_shortest_form_as_decimal_ts_does() {
        // The cases of decimal.test.ts, so both engines are held to the same text.
        let cases: [(f64, usize, &str); 29] = [
            (0.0, 3, "0.000"),
            (-0.0, 3, "0.000"),
            (1.0, 3, "1.000"),
            (1.2345, 3, "1.235"),
            (1.2344, 3, "1.234"),
            (0.0005, 3, "0.001"),
            (0.00049, 3, "0.000"),
            (-0.0004, 3, "0.000"),
            (-0.0005, 3, "-0.001"),
            (999.9995, 3, "1000.000"),
            (9.9995, 3, "10.000"),
            (1e-7, 3, "0.000"),
            (5e-7, 6, "0.000001"),
            (4.9e-7, 6, "0.000000"),
            (1.5e21, 3, "1500000000000000000000.000"),
            (123456.789, 0, "123457"),
            (0.5, 0, "1"),
            (0.4, 0, "0"),
            (-2.5, 0, "-3"),
            (12.3, 3, "12.300"),
            (0.1 + 0.2, 3, "0.300"),
            (8760.0, 1, "8760.0"),
            (-1234.5678, 2, "-1234.57"),
            (0.095, 2, "0.10"),
            (2.675, 2, "2.68"),
            (1.0005, 3, "1.001"),
            (9.995, 2, "10.00"),
            (0.000123456, 5, "0.00012"),
            (0.000125, 5, "0.00013"),
        ];
        for (x, places, text) in cases {
            assert_eq!(decimal_text(x, places), text, "{x} to {places} places");
        }
    }

    #[test]
    fn a_number_as_near_to_two_others_is_written_with_the_even_digit() {
        // As JavaScript and Python write them.
        let cases = [
            (189_393_224_039_563.125, "189393224039563.12"),
            (1_125_899_906_842_623.75, "1125899906842623.8"),
            (562_949_953_421_312.25, "562949953421312.2"),
            (-562_949_953_421_312.25, "-562949953421312.2"),
            (65_537.0 / 131_072.0, "0.5000076293945312"),
            (2f64.powi(-25), "2.9802322387695312e-8"),
            (-(2f64.powi(-25)), "-2.9802322387695312e-8"),
            (2f64.powi(-24), "5.960464477539063e-8"),
            (5e-324, "5e-324"),
            (f64::MAX, "1.7976931348623157e+308"),
        ];
        for (x, text) in cases {
            assert_eq!(canonical_number(x), text);
        }
        // As builds before protocol 0.50 wrote them, which is Rust's own choice.
        let earlier = [
            (189_393_224_039_563.125, "189393224039563.13"),
            (1_125_899_906_842_623.75, "1125899906842623.8"),
            (-562_949_953_421_312.25, "-562949953421312.3"),
            (2f64.powi(-25), "2.9802322387695313e-8"),
            (2f64.powi(-24), "5.960464477539063e-8"),
            (2f64.powi(-44), "5.684341886080802e-14"),
            (0.1, "0.1"),
            (-0.0, "0"),
            (1e21, "1e+21"),
        ];
        for (x, text) in earlier {
            assert_eq!(
                json_with(&json!({ "x": [x] }), Halves::Up),
                format!(r#"{{"x":[{text}]}}"#)
            );
        }
        // Values kept in 32 bits are often halfway: against their exact digits, which Rust gives.
        let mut seed: u32 = 0x9e37_79b9;
        let (mut ties, mut odd) = (0, 0);
        for _ in 0..100_000 {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            let x = f64::from(seed) / 2f64.powi(32) * 100.0;
            let x = f64::from(x as f32);
            let written = canonical_number(x);
            assert_eq!(written.parse::<f64>().unwrap(), x);
            let exact = format!("{x:.60}");
            let exact = exact.trim_end_matches('0');
            if x < 1e-6 || exact.len() != written.len() + 1 {
                continue;
            }
            ties += 1;
            odd += u32::from(format!("{x}") != written);
            assert!(
                exact.ends_with('5')
                    && matches!(
                        written.as_bytes().last(),
                        Some(b'0' | b'2' | b'4' | b'6' | b'8')
                    )
            );
        }
        assert!(
            ties > 1_000 && odd > 500,
            "{ties} ties, {odd} of them settled"
        );
    }

    #[test]
    fn the_fixed_notation_fast_path_agrees_with_the_general_form() {
        let mut seed: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut checked = 0;
        while checked < 200_000 {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            let x = f64::from_bits(seed);
            if !x.is_finite() || !(1e-6..1e21).contains(&x.abs()) {
                continue;
            }
            assert_eq!(canonical_number(x), scientific(x, Halves::Even), "{x:e}");
            checked += 1;
        }
        for x in [
            1e-6,
            9.999999999999999e20,
            0.1 + 0.2,
            123456789012345680.0,
            -42.5,
        ] {
            assert_eq!(canonical_number(x), scientific(x, Halves::Even), "{x:e}");
        }
    }

    use super::*;
    use serde_json::json;

    /// The shared golden vectors of SAD section 9.4, the ones the TypeScript and Python encoders pass.
    #[test]
    fn matches_the_shared_canonical_vectors() {
        let text = include_str!("../../../src/model/__fixtures__/canonical-vectors.json");
        let spec: Value = serde_json::from_str(text).unwrap();
        let mut failures = Vec::new();
        let mut unrepresentable = 0;
        for vec in spec["vectors"].as_array().unwrap() {
            let raw = vec["input"].as_str().unwrap();
            // Rust strings cannot hold a lone UTF-16 surrogate; the engine only ever sees UTF-8 text.
            let Ok(input) = serde_json::from_str::<Value>(raw) else {
                assert!(
                    raw.to_lowercase().contains("\\ud8")
                        || raw.to_lowercase().contains("\\udc")
                        || raw.to_lowercase().contains("\\ud"),
                    "{raw}"
                );
                unrepresentable += 1;
                continue;
            };
            let got = match vec["kind"].as_str().unwrap() {
                "number" => canonical_number(input.as_f64().unwrap()),
                "json" => canonical_json(&input),
                _ => canonical_cell(&input),
            };
            if got != vec["expected"].as_str().unwrap() {
                failures.push(format!("{}: {got:?}", vec["name"]));
            }
        }
        assert!(failures.is_empty(), "{failures:#?}");
        assert!(
            unrepresentable <= 3,
            "only lone-surrogate vectors may be skipped"
        );
    }

    #[test]
    fn writes_numbers_as_javascript_does() {
        for (x, s) in [
            (0.1, "0.1"),
            (1e21, "1e+21"),
            (1e-7, "1e-7"),
            (123.0, "123"),
            (-273.15, "-273.15"),
            (5e-324, "5e-324"),
        ] {
            assert_eq!(canonical_number(x), s);
        }
        assert_eq!(
            canonical_json(&json!({"b": 1, "a": [true, null]})),
            r#"{"a":[true,null],"b":1}"#
        );
    }
}
