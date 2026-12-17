//! Time zones (SAD decision D-43), read from the same file as src/units/zones.ts: which instant a
//! local time was in a zone of the IANA Time Zone Database (zones-<release>.json, built by
//! scripts/build-zones.mjs), or at a fixed offset from UTC. The tests here run the reference cases
//! that Python's zoneinfo computed (src/units/__fixtures__/zone-cases.json), as zones.test.ts runs
//! them through the TypeScript engine.
//!
//! A zone's local time is one instant, two when its clocks went back over it (the earlier and the
//! later), none when they jumped forward over it, or outside the registry's years. Every time is in
//! whole milliseconds, a local time counted as if it were UTC.

use crate::canonical::sha256_hex;
use crate::time::millis_from_iso;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::OnceLock;

/// The registry, byte for byte; a new release of the database is a new file.
pub const ZONES_JSON: &str = include_str!("../../../src/units/zones-2026e.json");

const SECOND: i64 = 1000;
const MINUTE: i64 = 60 * SECOND;
const DAY: i64 = 24 * 60 * MINUTE;
/// The fixed offsets a zone name may give: UTC-12:00 to UTC+14:00 in quarter hours.
const FIXED_MIN: i64 = -12 * 60;
const FIXED_MAX: i64 = 14 * 60;
/// The instants a date-time value can be: 0001-01-01T00:00:00.000Z to 9999-12-31T23:59:59.999Z.
const FIRST_INSTANT: i64 = -62_135_596_800_000;
const LAST_INSTANT: i64 = 253_402_300_799_999;

/// A zone's stretches of time with one offset each: where each starts (ascending, the first at the
/// registry's start), its offset in milliseconds east of UTC, and the least and greatest offset.
pub struct Segments {
    starts: Vec<i64>,
    offsets: Vec<i64>,
    lo: i64,
    hi: i64,
}

pub struct Registry {
    /// The registry file as parsed.
    pub file: Value,
    pub sha256: String,
    /// The first instant it holds and the instant after its last, in milliseconds.
    pub from: i64,
    pub to: i64,
    zones: HashMap<String, Segments>,
    links: HashMap<String, String>,
}

fn instant(file: &Value, key: &str) -> i64 {
    let text = file[key]
        .as_str()
        .unwrap_or_else(|| panic!("the time-zone registry has no {key}"));
    millis_from_iso(&format!("{}.000Z", text.trim_end_matches('Z')))
        .unwrap_or_else(|| panic!("the time-zone registry's {key} is not an instant"))
}

fn int(v: &Value, what: &str) -> i64 {
    v.as_i64()
        .unwrap_or_else(|| panic!("the time-zone registry's {what} is not a whole number"))
}

fn segments_of(zone: &Value, from: i64, to: i64) -> Segments {
    let id = zone["id"].as_str().unwrap_or("?");
    let offsets_of: Vec<i64> = zone["offsets"]
        .as_array()
        .unwrap_or_else(|| panic!("{id} lists no offsets"))
        .iter()
        .map(|o| int(&o[0], "offset") * SECOND)
        .collect();
    let offset = |k: &Value| -> i64 {
        let k = usize::try_from(int(k, "offset index")).unwrap_or(usize::MAX);
        *offsets_of
            .get(k)
            .unwrap_or_else(|| panic!("{id} names an offset it does not list"))
    };
    let mut starts = vec![from];
    let mut offsets = vec![offset(&zone["initial"])];
    for change in zone["changes"].as_array().into_iter().flatten() {
        starts.push(int(&change[0], "change") * SECOND);
        offsets.push(offset(&change[1]));
    }
    // What the reading relies on (the TypeScript engine's schema checks the same): the changes are
    // in order within the registry's years, and two changes are further apart than their jumps
    // together, so a local time is at most two instants.
    for i in 1..starts.len() {
        assert!(
            starts[i] > starts[i - 1] && starts[i] < to,
            "{id} changes out of order"
        );
        if i >= 2 {
            let jumps =
                (offsets[i - 1] - offsets[i - 2]).abs() + (offsets[i] - offsets[i - 1]).abs();
            assert!(
                starts[i] - starts[i - 1] > jumps,
                "{id} changes twice within {} s",
                (starts[i] - starts[i - 1]) / SECOND
            );
        }
    }
    let lo = *offsets.iter().min().expect("a zone keeps an offset");
    let hi = *offsets.iter().max().expect("a zone keeps an offset");
    Segments {
        starts,
        offsets,
        lo,
        hi,
    }
}

/// The registry, parsed when first needed.
pub fn registry() -> &'static Registry {
    static REGISTRY: OnceLock<Registry> = OnceLock::new();
    REGISTRY.get_or_init(|| {
        let file: Value = serde_json::from_str(ZONES_JSON).expect("the time-zone registry is JSON");
        assert_eq!(file["format"], "tracewell-zones");
        let (from, to) = (instant(&file, "from"), instant(&file, "to"));
        let zones = file["zones"]
            .as_array()
            .expect("the time-zone registry lists zones")
            .iter()
            .map(|z| {
                let id = z["id"].as_str().expect("a zone has a name").to_string();
                (id, segments_of(z, from, to))
            })
            .collect::<HashMap<_, _>>();
        let links = file["links"]
            .as_array()
            .expect("the time-zone registry lists links")
            .iter()
            .map(|l| {
                let name = l[0].as_str().expect("a link has a name").to_string();
                let zone = l[1].as_str().expect("a link leads to a zone").to_string();
                assert!(zones.contains_key(&zone), "{name} leads to no zone");
                (name, zone)
            })
            .collect();
        Registry {
            sha256: sha256_hex(ZONES_JSON.as_bytes()),
            file,
            from,
            to,
            zones,
            links,
        }
    })
}

/// Which instant (or instants) a local time was, in milliseconds since 1970-01-01T00:00Z.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reading {
    Unique(i64),
    /// The clocks went back over it at change `change` (an index of the zone's changes).
    Repeated {
        earlier: i64,
        later: i64,
        change: usize,
    },
    /// The clocks jumped forward over it at change `change`.
    Skipped {
        change: usize,
    },
    /// One of the instants it could be is outside the registry's years (for a fixed offset:
    /// outside the years 1 to 9999 that a date-time value can have).
    Outside,
}

/// A change of a zone's clocks: when, and the offsets before and after, in milliseconds east of UTC.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Change {
    pub index: usize,
    pub at: i64,
    pub before: i64,
    pub after: i64,
}

/// A zone of the registry, or a fixed offset, ready for reading local times.
#[derive(Clone, Copy)]
pub struct TimeZone {
    /// The registry's zone the name leads to, or None for a fixed offset.
    segments: Option<&'static Segments>,
    /// For a fixed offset: its milliseconds east of UTC.
    offset: i64,
}

/// The offset in minutes east of UTC that a fixed-offset name (UTC+05:30) gives, or None.
pub fn fixed_offset_minutes(name: &str) -> Option<i64> {
    let b = name.as_bytes();
    if b.len() != 9 || !name.starts_with("UTC") || b[6] != b':' {
        return None;
    }
    let digits = |r: std::ops::Range<usize>| -> Option<i64> {
        let part = name.get(r)?;
        part.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| part.parse().ok())?
    };
    let (hours, minutes) = (digits(4..6)?, digits(7..9)?);
    if minutes % 15 != 0 || minutes > 45 {
        return None;
    }
    let total = match b[3] {
        b'+' => hours * 60 + minutes,
        b'-' if hours * 60 + minutes > 0 => -(hours * 60 + minutes),
        _ => return None,
    };
    (FIXED_MIN..=FIXED_MAX).contains(&total).then_some(total)
}

/// The name of a fixed offset of whole minutes, such as UTC+05:30 (UTC+00:00 for none).
#[cfg(test)] // Only the tests name offsets; the browser engine's twin serves its own tests.
pub fn fixed_offset_name(minutes: i64) -> String {
    let sign = if minutes < 0 { '-' } else { '+' };
    let abs = minutes.abs();
    format!("UTC{sign}{:02}:{:02}", abs / 60, abs % 60)
}

/// A change of a zone's clocks as the clock-change check matches it (ClockChange, SAD decision
/// D-47): the local time it happened at, as the clocks showed it just before, counted as if UTC;
/// the offsets before and after, in milliseconds east of UTC; and the zone.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClockChange {
    pub wall: i64,
    pub before: i64,
    pub after: i64,
    pub zone: &'static str,
}

/// Every change of the registry's zones' clocks by its shift (after - before), each shift's by
/// local time, then zone (changesByShift).
fn changes_by_shift() -> &'static HashMap<i64, Vec<ClockChange>> {
    static CHANGES: OnceLock<HashMap<i64, Vec<ClockChange>>> = OnceLock::new();
    CHANGES.get_or_init(|| {
        let mut groups: HashMap<i64, Vec<ClockChange>> = HashMap::new();
        for (id, s) in &registry().zones {
            for i in 1..s.starts.len() {
                let (before, after) = (s.offsets[i - 1], s.offsets[i]);
                if before == after {
                    continue;
                }
                groups.entry(after - before).or_default().push(ClockChange {
                    wall: s.starts[i] + before,
                    before,
                    after,
                    zone: id.as_str(),
                });
            }
        }
        // Zone names are ASCII, so their byte order is the order JavaScript compares them in.
        for group in groups.values_mut() {
            group.sort_by(|a, b| a.wall.cmp(&b.wall).then_with(|| a.zone.cmp(b.zone)));
        }
        groups
    })
}

/// The changes of clocks by `shift` milliseconds (after - before) whose local time is after `from`
/// and at or before `to`, both local times counted as if UTC; in order of local time, then zone
/// (clockChangesBetween).
pub fn clock_changes_between(shift: i64, from: i64, to: i64) -> &'static [ClockChange] {
    let Some(group) = changes_by_shift().get(&shift) else {
        return &[];
    };
    let lo = group.partition_point(|c| c.wall <= from);
    let hi = group.partition_point(|c| c.wall <= to).max(lo);
    &group[lo..hi]
}

/// An offset from UTC in milliseconds as UTC+01:00 or UTC-00:44:30, its seconds written only when
/// it has some (utcOffsetName).
pub fn utc_offset_name(ms: i64) -> String {
    let sign = if ms < 0 { '-' } else { '+' };
    let total = ms.abs() / SECOND;
    let hm = format!("UTC{sign}{:02}:{:02}", total / 3600, total / 60 % 60);
    if total % 60 == 0 {
        hm
    } else {
        format!("{hm}:{:02}", total % 60)
    }
}

/// The zone a name gives, with the registry's name for it: a zone of the registry, another name
/// of one (US/Central leads to America/Chicago), or a fixed offset (UTC+05:30, its own name).
pub fn find_zone(name: &str) -> Option<(String, TimeZone)> {
    if let Some(minutes) = fixed_offset_minutes(name) {
        let zone = TimeZone {
            segments: None,
            offset: minutes * MINUTE,
        };
        return Some((name.to_string(), zone));
    }
    let r = registry();
    let id = r.links.get(name).map_or(name, String::as_str);
    let segments = r.zones.get(id)?;
    let zone = TimeZone {
        segments: Some(segments),
        offset: 0,
    };
    Some((id.to_string(), zone))
}

/// The last index whose start is at or before `t`, or None.
fn last_at_or_before(starts: &[i64], t: i64) -> Option<usize> {
    starts.partition_point(|&s| s <= t).checked_sub(1)
}

impl TimeZone {
    /// True for a fixed offset from UTC, which holds for any year.
    pub fn fixed(&self) -> bool {
        self.segments.is_none()
    }

    /// Which instant (or instants) the local time `wall` was; `wall` is the local time counted as
    /// if it were UTC. None only if the registry were damaged, which its own checks rule out.
    pub fn read_local(&self, wall: i64) -> Option<Reading> {
        let Some(s) = self.segments else {
            // A fixed offset holds for any year a date-time value can have.
            let utc = wall - self.offset;
            return Some(if (FIRST_INSTANT..=LAST_INSTANT).contains(&utc) {
                Reading::Unique(utc)
            } else {
                Reading::Outside
            });
        };
        let r = registry();
        if wall - s.hi < r.from || wall - s.lo >= r.to {
            return Some(Reading::Outside);
        }
        let mut found: Vec<usize> = Vec::with_capacity(2);
        let mut skipped = None;
        let first = last_at_or_before(&s.starts, wall - s.hi).unwrap_or(0);
        for i in first..s.starts.len() {
            let start = s.starts[i];
            if start > wall - s.lo {
                break;
            }
            let offset = s.offsets[i];
            let end = s.starts.get(i + 1).copied().unwrap_or(r.to);
            let utc = wall - offset;
            if utc >= start && utc < end {
                found.push(i);
            }
            // The clocks jumped from the offset before to this one at `start`, past the local time.
            if i > 0 && start + s.offsets[i - 1] <= wall && wall < start + offset {
                skipped = Some(i - 1);
            }
        }
        match found[..] {
            [] => skipped.map(|change| Reading::Skipped { change }),
            [i] => Some(Reading::Unique(wall - s.offsets[i])),
            [i, j] if j == i + 1 => Some(Reading::Repeated {
                earlier: wall - s.offsets[i],
                later: wall - s.offsets[j],
                change: i,
            }),
            _ => None,
        }
    }

    /// The local day the instant `utc` falls in when each of its days starts `start`
    /// milliseconds after its local midnight (SAD decision D-44): the days since 1970-01-01 of the
    /// local date the day starts on, or None outside the registry's years. A day starts at the
    /// first instant whose local time is its date at `start`: where the clocks jumped forward over
    /// that time, at the jump; where they went back over it, at the earlier of the two.
    pub fn local_day(&self, utc: i64, start: i64) -> Option<i64> {
        let Some(s) = self.segments else {
            return Some((utc + self.offset - start).div_euclid(DAY));
        };
        let r = registry();
        if utc < r.from || utc >= r.to {
            return None;
        }
        let i = last_at_or_before(&s.starts, utc)?;
        let offset = s.offsets[i];
        let wall = utc + offset;
        let day = (wall - start).div_euclid(DAY);
        if i > 0 {
            // After the clocks went back, the local times up to the one they went back from come
            // again: a day whose start was among them began before they went back, on the clocks'
            // first pass.
            let before = s.offsets[i - 1];
            let back_from = s.starts[i] + before;
            if offset < before && wall < back_from && (day + 1) * DAY + start < back_from {
                return Some(day + 1);
            }
        }
        Some(day)
    }

    /// The first instant of local day `day` when each of its days starts `start` milliseconds
    /// after its local midnight (dayStartInstant, SAD decision D-45), as local_day counts the
    /// days: the earliest instant from the registry's first on that local_day places in that day
    /// or a later one, or None when no instant before the registry's end is. A fixed offset's day
    /// starts at its date at `start`, in any year.
    pub fn day_start(&self, day: i64, start: i64) -> Option<i64> {
        let wall = day * DAY + start;
        let Some(s) = self.segments else {
            return Some(wall - self.offset);
        };
        let r = registry();
        // The first stretch that starts in that day or a later one: the day starts in the
        // stretch before it, or else where it starts.
        let lo = s
            .starts
            .partition_point(|&t| self.local_day(t, start).is_some_and(|d| d < day));
        if lo == 0 {
            return Some(r.from);
        }
        let next = s.starts.get(lo).copied();
        let utc = wall - s.offsets[lo - 1];
        if utc < next.unwrap_or(r.to) {
            Some(utc)
        } else {
            next
        }
    }

    /// The offset in milliseconds east of UTC kept at the instant `utc`, or None outside the
    /// registry's years.
    #[cfg(test)] // The tests check readings against it.
    pub fn offset_at(&self, utc: i64) -> Option<i64> {
        let Some(s) = self.segments else {
            return Some(self.offset);
        };
        let r = registry();
        if utc < r.from || utc >= r.to {
            return None;
        }
        last_at_or_before(&s.starts, utc).map(|i| s.offsets[i])
    }

    /// The changes of its clocks at instants from `from` to `to` inclusive, in order; none for a
    /// fixed offset.
    pub fn changes(&self, from: i64, to: i64) -> Vec<Change> {
        let Some(s) = self.segments else {
            return Vec::new();
        };
        let first = last_at_or_before(&s.starts, from).unwrap_or(0).max(1);
        (first..s.starts.len())
            .take_while(|&i| s.starts[i] <= to)
            .filter(|&i| s.starts[i] >= from)
            .map(|i| Change {
                index: i - 1,
                at: s.starts[i],
                before: s.offsets[i - 1],
                after: s.offsets[i],
            })
            .collect()
    }

    /// Its change `index`, or None for an index it has not.
    #[cfg(test)] // The tests check changes by index.
    pub fn change(&self, index: usize) -> Option<Change> {
        let s = self.segments?;
        let at = *s.starts.get(index + 1)?;
        Some(Change {
            index,
            at,
            before: s.offsets[index],
            after: s.offsets[index + 1],
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::time::iso_from_millis;

    const HOUR: i64 = 3_600_000;

    /// A local time such as 2026-03-29T01:30:00, counted as if it were UTC.
    fn wall(local: &str) -> i64 {
        millis_from_iso(&format!("{local}.000Z")).expect("a local time")
    }

    fn zone(name: &str) -> TimeZone {
        find_zone(name)
            .unwrap_or_else(|| panic!("no zone {name}"))
            .1
    }

    fn instants(r: Reading) -> Value {
        match r {
            Reading::Outside => Value::from("outside"),
            Reading::Skipped { .. } => Value::Array(vec![]),
            Reading::Unique(u) => Value::from(vec![iso_from_millis(u)]),
            Reading::Repeated { earlier, later, .. } => {
                Value::from(vec![iso_from_millis(earlier), iso_from_millis(later)])
            }
        }
    }

    #[test]
    fn the_registry_is_release_2026e_from_1970_to_the_end_of_2037() {
        let r = registry();
        assert_eq!(r.file["version"], "2026e");
        assert_eq!((r.zones.len(), r.links.len()), (312, 206));
        assert_eq!(r.from, 0);
        assert_eq!(r.to, 2_145_916_800_000);
        assert_eq!(r.sha256, sha256_hex(ZONES_JSON.as_bytes()));
    }

    #[test]
    fn reading_agrees_with_every_reference_case() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../../src/units/__fixtures__/zone-cases.json"
        ))
        .expect("the reference cases are JSON");
        let mut wrong = Vec::new();
        let mut kinds: HashMap<&str, usize> = HashMap::new();
        for case in cases["cases"].as_array().expect("cases") {
            let (name, local) = (case[0].as_str().unwrap(), case[1].as_str().unwrap());
            let reading = zone(name).read_local(wall(local)).expect("a reading");
            let kind = match reading {
                Reading::Unique(_) => "unique",
                Reading::Repeated { .. } => "repeated",
                Reading::Skipped { .. } => "skipped",
                Reading::Outside => "outside",
            };
            *kinds.entry(kind).or_default() += 1;
            if instants(reading) != case[2] {
                wrong.push(format!("{name} {local}: {}", instants(reading)));
            }
        }
        assert!(wrong.is_empty(), "{wrong:?}");
        let counts = ["unique", "repeated", "skipped", "outside"].map(|k| kinds[k]);
        assert_eq!(counts, [2386, 1286, 644, 67]);
    }

    #[test]
    fn names_the_change_that_skipped_or_repeated_the_time() {
        let london = zone("Europe/London");
        let Some(Reading::Skipped { change: spring }) =
            london.read_local(wall("2026-03-29T01:30:00"))
        else {
            panic!("not skipped");
        };
        let Some(Reading::Repeated {
            earlier,
            later,
            change: autumn,
        }) = london.read_local(wall("2026-10-25T01:30:00"))
        else {
            panic!("not repeated");
        };
        assert_eq!(
            (iso_from_millis(earlier), iso_from_millis(later)),
            (
                "2026-10-25T00:30:00.000Z".to_string(),
                "2026-10-25T01:30:00.000Z".to_string()
            )
        );
        assert_eq!(
            london.change(spring),
            Some(Change {
                index: spring,
                at: wall("2026-03-29T01:00:00"),
                before: 0,
                after: HOUR
            })
        );
        assert_eq!(
            london.change(autumn),
            Some(Change {
                index: autumn,
                at: wall("2026-10-25T01:00:00"),
                before: HOUR,
                after: 0
            })
        );
        assert_eq!(autumn, spring + 1);
    }

    #[test]
    fn reads_every_instant_back_from_its_local_time_in_every_zone() {
        let r = registry();
        let mut ids: Vec<&String> = r.zones.keys().collect();
        ids.sort();
        // A day and two hours from either end: no zone's offsets span more (Samoa's).
        let (lo, hi) = (r.from / 1000 + 26 * 3600, r.to / 1000 - 26 * 3600);
        let mut state: u64 = 43;
        let mut next = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        for _ in 0..20_000 {
            let id = ids[(next() % ids.len() as u64) as usize];
            let utc = (lo + (next() % (hi - lo) as u64) as i64) * 1000;
            let z = zone(id);
            let offset = z.offset_at(utc).expect("inside the registry");
            let back = match z.read_local(utc + offset) {
                Some(Reading::Unique(u)) => u == utc,
                Some(Reading::Repeated { earlier, later, .. }) => earlier == utc || later == utc,
                _ => false,
            };
            assert!(back, "{id} at {}", iso_from_millis(utc));
        }
    }

    #[test]
    fn local_day_agrees_with_the_first_instant_each_day_starts_at_around_every_change() {
        // As zones.test.ts: around every change of every zone from 2020 to 2030, the day an
        // instant falls in started at or before it, and the next starts after it.
        let hour = 3_600_000;
        let start_of = |z: &TimeZone, d: i64, start: i64| match z.read_local(d * DAY + start) {
            Some(Reading::Unique(u)) => Some(u),
            Some(Reading::Repeated { earlier, .. }) => Some(earlier),
            Some(Reading::Skipped { change }) => z.change(change).map(|c| c.at),
            _ => None,
        };
        let r = registry();
        let mut ids: Vec<&String> = r.zones.keys().collect();
        ids.sort();
        let (from, to) = (
            millis_from_iso("2020-01-01T00:00:00.000Z").expect("an instant"),
            millis_from_iso("2031-01-01T00:00:00.000Z").expect("an instant"),
        );
        let mut checked = 0;
        for id in ids {
            let z = zone(id);
            for c in z.changes(from, to) {
                for dt in [
                    -3 * hour,
                    -hour,
                    -1,
                    0,
                    1,
                    hour / 2,
                    hour,
                    2 * hour,
                    3 * hour,
                ] {
                    let t = c.at + dt;
                    for h in [0, 1, 2, 3, 4, 5, 6, 9, 12, 23] {
                        let d = z.local_day(t, h * hour).expect("inside the registry");
                        let begins = start_of(&z, d, h * hour).expect("a start");
                        let next = start_of(&z, d + 1, h * hour).expect("the next start");
                        assert!(
                            begins <= t && t < next,
                            "{id} {} from {h}:00: day {d}",
                            iso_from_millis(t)
                        );
                        checked += 1;
                    }
                }
            }
        }
        assert!(checked > 50_000, "{checked}");
    }

    #[test]
    fn day_start_is_where_local_day_turns_to_the_day_around_every_change_of_every_zone() {
        // As zones.test.ts: for each day around each change the registry holds, the first
        // instant local_day places in the day or later, the instant before it in an earlier day.
        let hour = 3_600_000;
        let r = registry();
        let mut ids: Vec<&String> = r.zones.keys().collect();
        ids.sort();
        let mut checked = 0;
        for id in ids {
            let z = zone(id);
            for c in z.changes(r.from, r.to) {
                for h in [0, 2, 6, 23] {
                    let around = z.local_day(c.at, h * hour).expect("inside the registry");
                    for d in [around - 1, around, around + 1] {
                        let t = z.day_start(d, h * hour).expect("a start");
                        let turns = z.local_day(t, h * hour).is_some_and(|x| x >= d)
                            && (t == r.from || z.local_day(t - 1, h * hour).is_some_and(|x| x < d));
                        assert!(turns, "{id} day {d} from {h}:00: {}", iso_from_millis(t));
                        checked += 1;
                    }
                }
            }
        }
        assert!(checked > 100_000, "{checked}");
    }

    #[test]
    fn day_start_is_the_jump_leaves_a_skipped_day_empty_and_holds_at_the_edges() {
        let hour = 3_600_000;
        let at = |iso: &str| millis_from_iso(iso).expect("an instant");
        let day = |date: &str| at(&format!("{date}T00:00:00.000Z")) / DAY;
        let london = zone("Europe/London");
        assert_eq!(
            london.day_start(day("2026-07-01"), 6 * hour),
            Some(at("2026-07-01T05:00:00.000Z"))
        );
        assert_eq!(
            london.day_start(day("2026-03-29"), 3 * hour / 2),
            Some(at("2026-03-29T01:00:00.000Z"))
        );
        assert_eq!(
            london.day_start(day("2026-10-25"), hour),
            Some(at("2026-10-25T00:00:00.000Z"))
        );
        // Samoa skipped 30 December 2011: it starts where the 31st does and holds no time.
        let apia = zone("Pacific/Apia");
        assert_eq!(
            apia.day_start(day("2011-12-30"), 0),
            Some(at("2011-12-30T10:00:00.000Z"))
        );
        assert_eq!(
            apia.day_start(day("2011-12-31"), 0),
            Some(at("2011-12-30T10:00:00.000Z"))
        );
        // Kiritimati keeps UTC+14: its 1 January 2038 starts within the registry.
        let kiritimati = zone("Pacific/Kiritimati");
        assert_eq!(
            kiritimati.day_start(day("2038-01-01"), 0),
            Some(at("2037-12-31T10:00:00.000Z"))
        );
        assert_eq!(kiritimati.day_start(day("2038-01-02"), 0), None);
        let r = registry();
        assert_eq!(london.day_start(day("1960-01-01"), 0), Some(r.from));
        assert_eq!(
            zone("America/Chicago").day_start(day("2038-01-01"), 0),
            None
        );
        assert_eq!(
            zone("UTC-03:30").day_start(day("1900-01-01"), 6 * hour),
            Some(at("1900-01-01T09:30:00.000Z"))
        );
    }

    #[test]
    fn is_outside_the_registry_when_an_instant_the_time_could_be_is_outside_it() {
        let london = zone("Europe/London");
        assert_eq!(
            london.read_local(wall("1970-01-01T00:59:59")),
            Some(Reading::Outside)
        );
        assert_eq!(
            london.read_local(wall("1970-01-01T01:00:00")),
            Some(Reading::Unique(0))
        );
        assert_eq!(
            london.read_local(wall("2038-01-01T00:00:00")),
            Some(Reading::Outside)
        );
        assert_eq!(london.offset_at(-1), None);
        assert_eq!(london.offset_at(2_145_916_800_000), None);
    }

    #[test]
    fn finds_a_zone_by_its_name_or_another_name_of_it() {
        assert_eq!(
            find_zone("US/Central").map(|z| z.0).as_deref(),
            Some("America/Chicago")
        );
        assert_eq!(
            find_zone("Europe/Kiev").map(|z| z.0).as_deref(),
            Some("Europe/Kyiv")
        );
        assert_eq!(
            find_zone("Europe/London").map(|z| z.0).as_deref(),
            Some("Europe/London")
        );
        for name in [
            "europe/london",
            "London",
            "Mars/Olympus_Mons",
            "",
            "UTC",
            "GMT",
            "Etc/GMT+5",
        ] {
            assert!(find_zone(name).is_none(), "{name}");
        }
        let local = wall("2026-11-01T01:30:00");
        assert_eq!(
            zone("US/Central").read_local(local),
            zone("America/Chicago").read_local(local)
        );
    }

    #[test]
    fn finds_a_fixed_offset_in_quarter_hours_for_any_year() {
        let found = [
            "UTC+00:00",
            "UTC+05:45",
            "UTC-03:30",
            "UTC+14:00",
            "UTC-12:00",
        ]
        .map(fixed_offset_minutes);
        assert_eq!(
            found,
            [Some(0), Some(345), Some(-210), Some(840), Some(-720)]
        );
        for name in [
            "UTC-00:00",
            "UTC+14:15",
            "UTC-12:15",
            "UTC+05:10",
            "UTC+5:30",
            "UTC+05:60",
            "UTC 05:30",
            "UTC+0+:30",
            "UTC+05:4é",
        ] {
            assert_eq!(fixed_offset_minutes(name), None, "{name}");
            assert!(find_zone(name).is_none(), "{name}");
        }
        let kathmandu = zone("UTC+05:45");
        assert!(kathmandu.fixed());
        assert_eq!(
            kathmandu.read_local(wall("1900-01-01T05:45:00")),
            Some(Reading::Unique(
                millis_from_iso("1900-01-01T00:00:00.000Z").unwrap()
            ))
        );
        assert_eq!(kathmandu.offset_at(i64::MAX / 2), Some(345 * MINUTE));
        // No instant before year 1 or after year 9999.
        assert_eq!(
            kathmandu.read_local(wall("0001-01-01T05:44:59")),
            Some(Reading::Outside)
        );
        assert!(matches!(
            kathmandu.read_local(wall("0001-01-01T05:45:00")),
            Some(Reading::Unique(_))
        ));
        let west = zone("UTC-12:00");
        assert_eq!(
            west.read_local(wall("9999-12-31T12:00:00")),
            Some(Reading::Outside)
        );
        assert!(matches!(
            west.read_local(wall("9999-12-31T11:59:59")),
            Some(Reading::Unique(_))
        ));
        assert!(kathmandu.changes(0, 2_000_000_000_000).is_empty());
        let names = [0, 345, -210, 840, -720, 60].map(fixed_offset_name);
        assert_eq!(
            names,
            [
                "UTC+00:00",
                "UTC+05:45",
                "UTC-03:30",
                "UTC+14:00",
                "UTC-12:00",
                "UTC+01:00"
            ]
        );
    }

    #[test]
    fn finds_the_changes_of_every_zone_by_shift_and_local_time() {
        let found = clock_changes_between(
            HOUR,
            wall("2026-03-29T00:00:00"),
            wall("2026-03-29T01:00:00"),
        );
        assert_eq!(
            found.iter().map(|c| c.zone).collect::<Vec<_>>(),
            [
                "Atlantic/Canary",
                "Atlantic/Faroe",
                "Atlantic/Madeira",
                "Europe/Dublin",
                "Europe/Lisbon",
                "Europe/London"
            ]
        );
        for c in found {
            assert_eq!(
                (c.wall, c.before, c.after),
                (wall("2026-03-29T01:00:00"), 0, HOUR)
            );
        }
        assert!(
            clock_changes_between(
                HOUR,
                wall("2026-03-29T01:00:00"),
                wall("2026-03-29T01:59:59")
            )
            .is_empty()
        );
        assert!(clock_changes_between(7 * MINUTE, 0, 2_200_000_000_000).is_empty());
        // Each change of each zone from 2020 to 2030, once, at its local time.
        let (from, to) = (wall("2020-01-01T00:00:00"), wall("2031-01-01T00:00:00"));
        for id in registry().zones.keys() {
            for c in zone(id).changes(from, to) {
                if c.after == c.before {
                    continue;
                }
                let local = c.at + c.before;
                let mine: Vec<_> = clock_changes_between(c.after - c.before, local - 1, local)
                    .iter()
                    .filter(|x| x.zone == id)
                    .collect();
                assert_eq!(mine.len(), 1, "{id} {}", c.at);
                assert_eq!(
                    (mine[0].wall, mine[0].before, mine[0].after),
                    (local, c.before, c.after)
                );
            }
        }
    }

    #[test]
    fn names_an_offset_with_its_seconds_when_it_has_some() {
        assert_eq!(utc_offset_name(0), "UTC+00:00");
        assert_eq!(utc_offset_name(5 * HOUR + 30 * MINUTE), "UTC+05:30");
        assert_eq!(utc_offset_name(-(3 * HOUR + 30 * MINUTE)), "UTC-03:30");
        assert_eq!(
            utc_offset_name(-(44 * MINUTE + 30 * SECOND)),
            "UTC-00:44:30"
        );
        assert_eq!(utc_offset_name(14 * HOUR), fixed_offset_name(14 * 60));
    }

    #[test]
    fn lists_the_changes_between_two_instants_both_included() {
        let london = zone("Europe/London");
        let at = wall("2026-03-29T01:00:00");
        let changes: Vec<(i64, i64, i64)> = london
            .changes(wall("2026-01-01T00:00:00"), wall("2027-01-01T00:00:00"))
            .iter()
            .map(|c| (c.at, c.before, c.after))
            .collect();
        assert_eq!(
            changes,
            [(at, 0, HOUR), (wall("2026-10-25T01:00:00"), HOUR, 0)]
        );
        assert_eq!(london.changes(at, at).len(), 1);
        assert!(
            zone("Asia/Kolkata")
                .changes(wall("1980-01-01T00:00:00"), wall("2037-01-01T00:00:00"))
                .is_empty()
        );
        assert_eq!(zone("Asia/Kolkata").change(0), None);
    }
}
