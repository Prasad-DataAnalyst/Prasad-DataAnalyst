//! Rule packs, row sets and issue drafts (SAD sections 7.7 and 7.8), as the TypeScript rules
//! module: the packs are the same JSON files, byte for byte, so their SHA-256 in a project means
//! the same rules whichever engine ran them. A release of a built-in pack is never changed: a new
//! release is a new file beside it (SAD decision D-47), and both engines carry every release.

use crate::canonical::{canonical_number, sha256_hex};
use crate::error::{Text, TextArg, TextValue};
use serde_json::{Value, json};
use std::sync::{Arc, OnceLock};

pub const GENERIC_DQ_0_1_0_JSON: &str =
    include_str!("../../../src/rules/packs/generic-dq-0.1.0.json");
pub const GENERIC_DQ_0_2_0_JSON: &str =
    include_str!("../../../src/rules/packs/generic-dq-0.2.0.json");
pub const GENERIC_DQ_0_3_0_JSON: &str =
    include_str!("../../../src/rules/packs/generic-dq-0.3.0.json");
pub const SYSTEM_0_1_0_JSON: &str = include_str!("../../../src/rules/packs/system-0.1.0.json");
pub const SYSTEM_0_2_0_JSON: &str = include_str!("../../../src/rules/packs/system-0.2.0.json");
/// The coverage OGMP 2.0 expects (FR-MET-11, SAD decision D-39): rules a reconciliation checks
/// over its sites, which check runs do not run.
pub const OGMP_JSON: &str = include_str!("../../../src/rules/packs/ogmp-0.1.0.json");

/// The check primitives that look at a reconciliation's sites rather than a dataset's rows.
pub const COVERAGE_KINDS: [&str; 4] = [
    "site_sampling",
    "site_follow_up",
    "site_threshold",
    "site_screening",
];

pub struct Rule {
    pub id: String,
    pub version: String,
    pub title: String,
    pub severity: String,
    pub category: String,
    pub message: String,
    pub explanation: String,
    pub source: String,
    pub applies_to: Value,
    pub check: Value,
}

impl Rule {
    pub fn kind(&self) -> &str {
        self.check["kind"].as_str().unwrap_or("")
    }

    /// Whether the rule is about a reconciliation's sites (decision D-39).
    pub fn is_coverage(&self) -> bool {
        COVERAGE_KINDS.contains(&self.kind())
    }
}

pub struct Pack {
    pub id: String,
    pub version: String,
    pub sha256: String,
    pub rules: Vec<Rule>,
}

impl Pack {
    fn parse(text: &str) -> Pack {
        let v: Value = serde_json::from_str(text).unwrap_or(Value::Null);
        Pack::from_value(&v, sha256_hex(text.as_bytes()))
    }

    /// A pack from its JSON, which follows the rule-pack format, and the SHA-256 that names it.
    pub fn from_value(v: &Value, sha256: String) -> Pack {
        let s = |r: &Value, k: &str| r[k].as_str().unwrap_or_default().to_string();
        Pack {
            id: s(v, "id"),
            version: s(v, "version"),
            sha256,
            rules: v["rules"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|r| Rule {
                    id: s(r, "id"),
                    version: s(r, "version"),
                    title: s(r, "title"),
                    severity: s(r, "severity"),
                    category: s(r, "category"),
                    message: s(r, "message"),
                    explanation: s(r, "explanation"),
                    source: s(r, "source"),
                    applies_to: r["appliesTo"].clone(),
                    check: r["check"].clone(),
                })
                .collect(),
        }
    }

    pub fn reference(&self) -> Value {
        json!({ "id": self.id, "version": self.version, "sha256": self.sha256 })
    }
}

/// The built-in packs a check run runs, in the order they run (CHECK_PACK_IDS).
pub const CHECK_PACK_IDS: [&str; 2] = ["tracewell.generic-dq", "tracewell.system"];

/// A release of a built-in pack (BuiltinRelease): the pack, and its file's exact text, which a
/// project file stores.
pub struct Release {
    pub pack: Pack,
    pub text: &'static str,
}

/// Every release of the built-in packs a check run runs, each pack's oldest first
/// (BUILTIN_RELEASES, SAD decision D-47).
pub fn releases() -> &'static [Release] {
    static RELEASES: OnceLock<Vec<Release>> = OnceLock::new();
    RELEASES.get_or_init(|| {
        [
            GENERIC_DQ_0_1_0_JSON,
            GENERIC_DQ_0_2_0_JSON,
            GENERIC_DQ_0_3_0_JSON,
            SYSTEM_0_1_0_JSON,
            SYSTEM_0_2_0_JSON,
        ]
        .into_iter()
        .map(|text| Release {
            pack: Pack::parse(text),
            text,
        })
        .collect()
    })
}

/// The releases a project created now runs: the latest of each built-in pack (LATEST_RELEASES).
pub fn latest_releases() -> Vec<&'static Release> {
    CHECK_PACK_IDS
        .iter()
        .filter_map(|id| releases().iter().rev().find(|r| r.pack.id == *id))
        .collect()
}

/// The releases of a project whose creation recorded none (FIRST_RELEASES): one made before
/// decision D-47, when the first releases were the only ones.
pub fn first_releases() -> Vec<&'static Release> {
    CHECK_PACK_IDS
        .iter()
        .filter_map(|id| releases().iter().find(|r| r.pack.id == *id))
        .collect()
}

/// The release a reference names (its ID, version and SHA-256), or None when this version does
/// not carry it (builtinRelease).
pub fn builtin_release(r: &Value) -> Option<&'static Release> {
    releases().iter().find(|x| {
        r["id"] == x.pack.id.as_str()
            && r["version"] == x.pack.version.as_str()
            && r["sha256"] == x.pack.sha256.as_str()
    })
}

/// The latest release of a built-in pack, by its ID.
pub fn latest_pack(id: &str) -> Option<&'static Pack> {
    releases()
        .iter()
        .rev()
        .map(|r| &r.pack)
        .find(|p| p.id == id)
}

/// The built-in pack of the coverage OGMP 2.0 expects.
pub fn ogmp_pack() -> &'static Pack {
    static PACK: OnceLock<Pack> = OnceLock::new();
    PACK.get_or_init(|| Pack::parse(OGMP_JSON))
}

/// A rule of the latest releases of the built-in packs.
pub fn find_rule(rule_id: &str) -> Option<(&'static Pack, &'static Rule)> {
    latest_releases()
        .into_iter()
        .map(|r| &r.pack)
        .find_map(|p| p.rules.iter().find(|r| r.id == rule_id).map(|r| (p, r)))
}

/// A rule-pack installed from a signed file (rulepacks.rs): what the log recorded of it
/// (InstalledRulePack), the pack as the file held it, and its rules.
pub struct Installed {
    pub info: Value,
    pub json: Value,
    pub pack: Pack,
}

impl Installed {
    pub fn new(info: Value, json: Value) -> Installed {
        let sha256 = info["sha256"].as_str().unwrap_or_default().to_string();
        let pack = Pack::from_value(&json, sha256);
        Installed { info, json, pack }
    }
}

/// The packs a project's check runs use, in the order they run (reducer.ts checkPacksOf): the
/// project's releases of the built-in packs, then the installed ones in install order. Cloning it
/// is cheap, so a check run on another thread takes its own.
#[derive(Clone)]
pub struct PackSet {
    builtin: Vec<&'static Release>,
    installed: Vec<Arc<Installed>>,
}

/// The packs of a project before its creation is replayed, as emptyProject has them: the first
/// releases, which a project made before decision D-47 keeps.
impl Default for PackSet {
    fn default() -> Self {
        PackSet {
            builtin: first_releases(),
            installed: Vec::new(),
        }
    }
}

impl PackSet {
    /// The packs of a project created now: the latest releases.
    pub fn latest() -> PackSet {
        PackSet {
            builtin: latest_releases(),
            installed: Vec::new(),
        }
    }

    pub fn iter(&self) -> impl Iterator<Item = &Pack> {
        self.builtin
            .iter()
            .map(|r| &r.pack)
            .chain(self.installed.iter().map(|i| &i.pack))
    }

    /// The releases of the built-in packs the project runs.
    pub fn builtin(&self) -> &[&'static Release] {
        &self.builtin
    }

    /// Runs other releases of the built-in packs from now on (D-47).
    pub fn set_builtin(&mut self, releases: Vec<&'static Release>) {
        self.builtin = releases;
    }

    /// The latest releases the project does not run yet (newerBuiltinPacks).
    pub fn newer_builtin(&self) -> Vec<&'static Release> {
        latest_releases()
            .into_iter()
            .filter(|r| !self.builtin.iter().any(|b| std::ptr::eq(*b, *r)))
            .collect()
    }

    pub fn installed(&self) -> impl Iterator<Item = &Installed> {
        self.installed.iter().map(Arc::as_ref)
    }

    /// Adds a pack; a newer version of an installed pack takes its place at the end.
    pub fn install(&mut self, i: Installed) {
        self.installed.retain(|x| x.pack.id != i.pack.id);
        self.installed.push(Arc::new(i));
    }

    pub fn find_rule(&self, rule_id: &str) -> Option<(&Pack, &Rule)> {
        self.iter()
            .find_map(|p| p.rules.iter().find(|r| r.id == rule_id).map(|r| (p, r)))
    }

    /// The packs a dataset that works to `conventions` runs (FR-CNV-02): the installed packs that
    /// state no conventions, and those whose conventions agree.
    pub fn agreeing(&self, conventions: &Value) -> PackSet {
        PackSet {
            builtin: self.builtin.clone(),
            installed: self
                .installed
                .iter()
                .filter(|i| {
                    i.json
                        .get("conventions")
                        .is_none_or(|c| crate::conventions::agree(c, conventions))
                })
                .cloned()
                .collect(),
        }
    }

    /// The packs as a check.run entry records them.
    pub fn references(&self) -> Vec<Value> {
        self.iter().map(Pack::reference).collect()
    }
}

/// Rows of a dataset, as a bitset (the TypeScript RowSet).
#[derive(Clone, Debug, PartialEq)]
pub struct RowSet {
    words: Vec<u64>,
    n: u64,
}

impl RowSet {
    pub fn new(n: u64) -> RowSet {
        RowSet {
            words: vec![0; n.div_ceil(64) as usize],
            n,
        }
    }

    pub fn insert(&mut self, r: u64) {
        if r < self.n {
            self.words[(r / 64) as usize] |= 1 << (r % 64);
        }
    }

    pub fn remove(&mut self, r: u64) {
        if r < self.n {
            self.words[(r / 64) as usize] &= !(1 << (r % 64));
        }
    }

    pub fn contains(&self, r: u64) -> bool {
        r < self.n && self.words[(r / 64) as usize] & (1 << (r % 64)) != 0
    }

    /// The number of rows the set can hold: the dataset's row count.
    pub fn capacity(&self) -> u64 {
        self.n
    }

    pub fn count(&self) -> u64 {
        self.words.iter().map(|w| w.count_ones() as u64).sum()
    }

    fn combine(&self, o: &RowSet, op: impl Fn(u64, u64) -> u64) -> RowSet {
        RowSet {
            words: self
                .words
                .iter()
                .enumerate()
                .map(|(i, w)| op(*w, o.words.get(i).copied().unwrap_or(0)))
                .collect(),
            n: self.n,
        }
    }

    pub fn union(&self, o: &RowSet) -> RowSet {
        self.combine(o, |a, b| a | b)
    }

    pub fn minus(&self, o: &RowSet) -> RowSet {
        self.combine(o, |a, b| a & !b)
    }

    pub fn intersect(&self, o: &RowSet) -> RowSet {
        self.combine(o, |a, b| a & b)
    }

    pub fn iter(&self) -> impl Iterator<Item = u64> + '_ {
        self.words.iter().enumerate().flat_map(|(i, &w)| {
            let mut bits = w;
            std::iter::from_fn(move || {
                if bits == 0 {
                    return None;
                }
                let b = bits.trailing_zeros() as u64;
                bits &= bits - 1;
                Some(i as u64 * 64 + b)
            })
        })
    }

    /// `{ count, ranges }` with at most `max` inclusive ranges, as RowSet.toRanges.
    pub fn to_ranges(&self, max: usize) -> Value {
        let mut ranges: Vec<[u64; 2]> = Vec::new();
        let mut current: Option<[u64; 2]> = None;
        for r in self.iter() {
            match current {
                Some([lo, hi]) if r == hi + 1 => current = Some([lo, r]),
                Some(range) => {
                    if ranges.len() >= max {
                        current = None;
                        break;
                    }
                    ranges.push(range);
                    current = Some([r, r]);
                }
                None => current = Some([r, r]),
            }
        }
        if let Some(range) = current
            && ranges.len() < max
        {
            ranges.push(range);
        }
        json!({ "count": self.count(), "ranges": ranges })
    }

    /// The row set as a project file's issues cache keeps it (decision D-13): `{ ranges }`, each an
    /// inclusive pair, while there are few, otherwise `{ words }`, the bitset's 64-bit words
    /// little-endian in base64, so the size stays bounded by the dataset's row count.
    pub fn to_cache(&self) -> Value {
        let limit = (self.words.len() / 8).max(64);
        let mut ranges: Vec<[u64; 2]> = Vec::new();
        for r in self.iter() {
            if let Some(last) = ranges.last_mut().filter(|last| r == last[1] + 1) {
                last[1] = r;
            } else if ranges.len() == limit {
                let bytes: Vec<u8> = self.words.iter().flat_map(|w| w.to_le_bytes()).collect();
                return json!({ "words": base64_encode(&bytes) });
            } else {
                ranges.push([r, r]);
            }
        }
        json!({ "ranges": ranges })
    }

    /// The row set of `n` rows from its cached form, or None when it is not one or names a row
    /// beyond `n`.
    pub fn from_cache(v: &Value, n: u64) -> Option<RowSet> {
        let mut set = RowSet::new(n);
        if let Some(text) = v["words"].as_str() {
            let bytes = base64_decode(text)?;
            if bytes.len() != set.words.len() * 8 {
                return None;
            }
            for (w, b) in set.words.iter_mut().zip(bytes.chunks_exact(8)) {
                *w = u64::from_le_bytes(b.try_into().ok()?);
            }
            let tail = n % 64;
            if tail != 0 && set.words.last().is_some_and(|w| w >> tail != 0) {
                return None;
            }
            return Some(set);
        }
        for range in v["ranges"].as_array()? {
            let (lo, hi) = (range[0].as_u64()?, range[1].as_u64()?);
            if lo > hi || hi >= n {
                return None;
            }
            for r in lo..=hi {
                set.insert(r);
            }
        }
        Some(set)
    }
}

const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard base64 with padding (RFC 4648 section 4).
pub fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(BASE64[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// The bytes of standard padded base64, or None when the text is not that.
pub fn base64_decode(text: &str) -> Option<Vec<u8>> {
    let t = text.as_bytes();
    if !t.len().is_multiple_of(4) {
        return None;
    }
    let value = |c: u8| BASE64.iter().position(|&x| x == c).map(|i| i as u32);
    let mut out = Vec::with_capacity(t.len() / 4 * 3);
    for (i, chunk) in t.chunks(4).enumerate() {
        let last = i == t.len() / 4 - 1;
        let pad = chunk.iter().rev().take_while(|&&c| c == b'=').count();
        if pad > 2 || (pad > 0 && !last) {
            return None;
        }
        let mut n = 0u32;
        for &c in &chunk[..4 - pad] {
            n = (n << 6) | value(c)?;
        }
        n <<= 6 * pad as u32;
        let bytes = [(n >> 16) as u8, (n >> 8) as u8, n as u8];
        out.extend_from_slice(&bytes[..3 - pad]);
    }
    Some(out)
}

/// A message variable: text, a number written as JavaScript writes it, or a part written with
/// `tx!`, which the interface translates before it fills its place (MessageVar).
#[derive(Clone)]
pub enum Var {
    Text(String),
    Num(f64),
    Part(Text),
}

impl Var {
    fn render(&self) -> String {
        match self {
            Var::Text(s) => s.clone(),
            Var::Num(n) => canonical_number(*n),
            Var::Part(t) => t.text.clone(),
        }
    }

    fn value(&self) -> TextValue {
        match self {
            Var::Part(t) => t.text_value(),
            v => TextValue::Plain(v.render()),
        }
    }
}

/// Fills `{name}` placeholders; unknown placeholders stay visible (message.ts).
#[cfg(test)]
pub fn render_message(template: &str, vars: &[(&str, Var)]) -> String {
    rule_text(template, vars).text
}

/// A rule's message for the interface to translate (ruleText, UI-09, SAD decision D-29): the
/// English, its `{name}` placeholders filled and unknown ones left visible, and the template with
/// the placeholders it fills numbered in the order they first appear.
pub fn rule_text(template: &str, vars: &[(&str, Var)]) -> Text {
    let mut text = String::with_capacity(template.len());
    let mut numbered = String::with_capacity(template.len());
    let mut order: Vec<&str> = Vec::new();
    let mut values = Vec::new();
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        text.push_str(&rest[..open]);
        numbered.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let name_len = after
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .unwrap_or(after.len());
        if name_len > 0 && after[name_len..].starts_with('}') {
            let name = &after[..name_len];
            // The last value given for a name wins, as later keys win in a JavaScript object spread.
            match vars.iter().rev().find(|(k, _)| *k == name) {
                Some((_, v)) => {
                    text.push_str(&v.render());
                    let i = order.iter().position(|n| *n == name).unwrap_or_else(|| {
                        order.push(name);
                        values.push(v.value());
                        order.len() - 1
                    });
                    numbered.push_str(&format!("{{{i}}}"));
                }
                None => {
                    let whole = &rest[open..open + name_len + 2];
                    text.push_str(whole);
                    numbered.push_str(whole);
                }
            }
            rest = &after[name_len + 1..];
        } else {
            text.push('{');
            numbered.push('{');
            rest = after;
        }
    }
    text.push_str(rest);
    numbered.push_str(rest);
    Text {
        text,
        template: Some(numbered),
        values,
    }
}

/// What a check found, before it becomes or updates an issue (IssueDraft).
#[derive(Clone)]
pub struct Draft {
    pub rule_id: String,
    pub rule_version: String,
    pub pack_id: String,
    pub severity: String,
    pub category: String,
    pub dataset_id: String,
    pub columns: Vec<String>,
    pub scope: &'static str,
    pub rows: RowSet,
    pub message: String,
    /// The message's template and values as the protocol carries them (`messageText`).
    pub message_text: Option<Value>,
    /// Kept as the TypeScript IssueDraft keeps it; no protocol answer carries it yet.
    #[allow(dead_code)]
    pub detail: Option<Value>,
}

impl Draft {
    /// The stable issue ID: the same rule, dataset and columns always give the same ID (id.ts).
    pub fn issue_id(&self) -> String {
        let mut cols = self.columns.clone();
        cols.sort();
        let h = sha256_hex(
            format!("{}|{}|{}", self.rule_id, self.dataset_id, cols.join(",")).as_bytes(),
        );
        format!("I-{}", &h[..12])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_rfc_4648_vectors() {
        for (plain, coded) in [
            ("", ""),
            ("f", "Zg=="),
            ("fo", "Zm8="),
            ("foo", "Zm9v"),
            ("foob", "Zm9vYg=="),
            ("fooba", "Zm9vYmE="),
            ("foobar", "Zm9vYmFy"),
        ] {
            assert_eq!(base64_encode(plain.as_bytes()), coded);
            assert_eq!(base64_decode(coded).as_deref(), Some(plain.as_bytes()));
        }
        assert_eq!(base64_decode("Zm9"), None);
        assert_eq!(base64_decode("Zg==Zg=="), None);
        assert_eq!(base64_decode("Z!=="), None);
    }

    #[test]
    fn row_sets_survive_the_cache_in_both_forms() {
        let n = 10_000;
        let mut few = RowSet::new(n);
        for r in [0, 1, 2, 500, 9_999] {
            few.insert(r);
        }
        let cached = few.to_cache();
        assert_eq!(
            cached,
            json!({ "ranges": [[0, 2], [500, 500], [9_999, 9_999]] })
        );
        assert_eq!(RowSet::from_cache(&cached, n), Some(few));

        let mut many = RowSet::new(n);
        for r in (0..n).step_by(3) {
            many.insert(r);
        }
        let cached = many.to_cache();
        assert!(cached["words"].is_string());
        assert_eq!(RowSet::from_cache(&cached, n), Some(many));

        assert_eq!(
            RowSet::from_cache(&json!({ "ranges": [[5, 10_000]] }), n),
            None
        );
        assert_eq!(RowSet::from_cache(&json!({ "ranges": [[6, 5]] }), n), None);
        assert_eq!(RowSet::from_cache(&json!({ "words": "AAAA" }), n), None);
        // Row 70 of a 70-row set: bit 6 of the second word.
        let beyond =
            json!({ "words": base64_encode(&[0, 0, 0, 0, 0, 0, 0, 0, 0x40, 0, 0, 0, 0, 0, 0, 0]) });
        assert_eq!(RowSet::from_cache(&beyond, 70), None);
        let last =
            json!({ "words": base64_encode(&[0, 0, 0, 0, 0, 0, 0, 0, 0x20, 0, 0, 0, 0, 0, 0, 0]) });
        assert_eq!(
            RowSet::from_cache(&last, 70).map(|s| s.iter().collect::<Vec<_>>()),
            Some(vec![69])
        );
    }

    #[test]
    fn loads_every_release_byte_for_byte_side_by_side() {
        let name = |rs: Vec<&Release>| -> Vec<String> {
            rs.iter()
                .map(|r| format!("{} {}", r.pack.id, r.pack.version))
                .collect()
        };
        assert_eq!(
            name(releases().iter().collect()),
            [
                "tracewell.generic-dq 0.1.0",
                "tracewell.generic-dq 0.2.0",
                "tracewell.generic-dq 0.3.0",
                "tracewell.system 0.1.0",
                "tracewell.system 0.2.0"
            ]
        );
        assert_eq!(
            name(first_releases()),
            ["tracewell.generic-dq 0.1.0", "tracewell.system 0.1.0"]
        );
        assert_eq!(
            name(latest_releases()),
            ["tracewell.generic-dq 0.3.0", "tracewell.system 0.2.0"]
        );
        for r in releases() {
            assert_eq!(r.pack.sha256, sha256_hex(r.text.as_bytes()));
            assert!(builtin_release(&r.pack.reference()).is_some_and(|x| std::ptr::eq(x, r)));
        }
        let mut other = releases()[0].pack.reference();
        other["sha256"] = json!("0".repeat(64));
        assert!(builtin_release(&other).is_none());
        assert_eq!(
            releases()[0].pack.sha256,
            sha256_hex(GENERIC_DQ_0_1_0_JSON.as_bytes())
        );
        // The latest releases hold the clock-change rule and the source-quality rules (D-49); a
        // project made before D-47 runs without them.
        assert!(find_rule("TW-TIME-008").is_some());
        assert!(find_rule("TW-DQ-008").is_some());
        assert!(find_rule("TW-DQ-009").is_some());
        assert!(find_rule("TW-DQ-005").is_some());
        let first = PackSet::default();
        assert!(first.find_rule("TW-TIME-008").is_none());
        assert!(first.find_rule("TW-DQ-008").is_none());
        assert_eq!(
            first
                .newer_builtin()
                .iter()
                .map(|r| format!("{} {}", r.pack.id, r.pack.version))
                .collect::<Vec<_>>(),
            ["tracewell.generic-dq 0.3.0", "tracewell.system 0.2.0"]
        );
        // The system pack's second release names any table a sheet's import took (D-48).
        let imp = |set: &PackSet| set.find_rule("TW-IMP-002").map(|(_, r)| r.message.clone());
        assert_eq!(
            imp(&first).as_deref(),
            Some("The sheet holds more than one table; the first was imported ({detail}).")
        );
        assert_eq!(
            imp(&PackSet::latest()).as_deref(),
            Some("The sheet holds more than one table; one of them was imported ({detail}).")
        );
        assert!(PackSet::latest().newer_builtin().is_empty());
        assert_eq!(
            latest_pack("tracewell.system").map(|p| p.rules.len()),
            Some(13)
        );
    }

    #[test]
    fn row_sets_combine_and_list_ranges() {
        let mut a = RowSet::new(200);
        for r in [0, 1, 2, 5, 64, 65, 199] {
            a.insert(r);
        }
        let mut b = RowSet::new(200);
        b.insert(1);
        b.insert(65);
        assert_eq!(a.count(), 7);
        assert_eq!(
            a.minus(&b).iter().collect::<Vec<_>>(),
            vec![0, 2, 5, 64, 199]
        );
        assert_eq!(a.intersect(&b).count(), 2);
        assert_eq!(
            a.to_ranges(1000),
            json!({ "count": 7, "ranges": [[0, 2], [5, 5], [64, 65], [199, 199]] })
        );
        assert_eq!(
            a.to_ranges(2),
            json!({ "count": 7, "ranges": [[0, 2], [5, 5]] })
        );
    }

    #[test]
    fn renders_messages_like_the_typescript_template() {
        let vars = [
            ("count", Var::Num(3.0)),
            ("column", Var::Text("Pressure".into())),
            ("min", Var::Num(-459.67)),
        ];
        assert_eq!(
            render_message("{count} in {column} below {min}; {other} {", &vars),
            "3 in Pressure below -459.67; {other} {"
        );
    }

    #[test]
    fn numbers_a_rules_placeholders_in_the_order_they_first_appear() {
        let vars = [
            ("column", Var::Part(crate::tx!("the dataset"))),
            ("count", Var::Num(3.0)),
            ("detail", Var::Text(String::new())),
            ("column", Var::Text("Pressure".into())),
            ("detail", Var::Part(crate::tx!("for the same {}", "Well"))),
        ];
        let t = rule_text(
            "{count} in {column} ({detail}); {count} again, {other} {",
            &vars,
        );
        assert_eq!(
            t.text,
            "3 in Pressure (for the same Well); 3 again, {other} {"
        );
        assert_eq!(
            t.json(),
            Some(json!({
                "template": "{0} in {1} ({2}); {0} again, {other} {",
                "values": ["3", "Pressure", { "template": "for the same {0}", "values": ["Well"] }],
            }))
        );
    }
}
