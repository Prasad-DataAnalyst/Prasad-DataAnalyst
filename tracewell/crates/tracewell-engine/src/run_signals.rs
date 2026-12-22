//! The time a site's equipment ran, from run signals (SAD decision D-50): readings that say whether
//! a compressor, a pump or the site itself was running when they were taken. methane/signals.ts
//! works it out by the same rules.
//!
//! - A series is the readings of one piece of equipment at a site, in every dataset that names it.
//!   Datasets that name no equipment give readings of the site itself: when their readings of a site
//!   follow one another in time, as months of one record do, they are one series, and otherwise one
//!   for each dataset, as records of two compressors would be.
//! - Of a series' readings at one time, the last holds, in the order of the datasets and their rows.
//! - A reading holds until the series' next one, as in a resample (decision D-45): the last holds for
//!   no time, as nothing says how long it lasted, and a date's holds for its own day at most.
//! - The site runs while any of its equipment runs, and is stopped while all of it is. The rest of the
//!   period is not known.
//!
//! Times are whole milliseconds, so every sum is exact, whatever the order it is made in.

use crate::methane::name_of;
use crate::time::MS_PER_DAY;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum RunState {
    Running,
    Stopped,
    Unknown,
}

/// What became of a reading (ReadingUse): the milliseconds of the period it held for, or why it
/// counts for nothing.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ReadingUse {
    Held(i64),
    LeftOut(&'static str),
}

/// The milliseconds of the period a site ran and was stopped; the rest of it is not known.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct SiteRunTime {
    pub running: i64,
    pub stopped: i64,
}

/// What a reading's value says (runStateOf); one with no value says nothing.
pub enum Condition {
    States(HashMap<String, RunState>),
    Threshold { test: String, value: f64 },
}

impl Condition {
    /// A role's run condition, as recorded.
    pub fn of(c: &Value) -> Condition {
        let test = c["test"].as_str().unwrap_or_default();
        if test != "states" {
            return Condition::Threshold {
                test: test.to_string(),
                value: c["value"].as_f64().unwrap_or(0.0),
            };
        }
        let mut says = HashMap::new();
        for (key, state) in [
            ("running", RunState::Running),
            ("stopped", RunState::Stopped),
        ] {
            for s in c[key].as_array().into_iter().flatten() {
                says.insert(s.as_str().unwrap_or_default().to_string(), state);
            }
        }
        Condition::States(says)
    }

    pub fn state_of(&self, v: &Value) -> RunState {
        match self {
            Condition::States(says) => name_of(v)
                .and_then(|state| says.get(&state).copied())
                .unwrap_or(RunState::Unknown),
            Condition::Threshold { test, value } => {
                let Some(v) = v.as_f64() else {
                    return RunState::Unknown;
                };
                let runs = match test.as_str() {
                    "above" => v > *value,
                    "at-least" => v >= *value,
                    "below" => v < *value,
                    _ => v <= *value,
                };
                if runs {
                    RunState::Running
                } else {
                    RunState::Stopped
                }
            }
        }
    }
}

/// A reading, with its place among all the readings added.
#[derive(Clone, Copy)]
struct Reading {
    index: usize,
    at: i64,
    date: bool,
    state: RunState,
}

type Series = Vec<Reading>;

#[derive(Default)]
struct SiteSeries {
    equipment: HashMap<String, Series>,
    /// The readings of the site itself, by dataset.
    own: BTreeMap<usize, Series>,
}

/// Time a series is known to run, or to be stopped.
struct Span {
    running: bool,
    from: i64,
    to: i64,
}

/// The readings of a project's run signals, added in the order of its datasets and their rows, and
/// then weighed once (RunReadings).
pub struct RunReadings {
    /// The period: its first instant and the first after it, in milliseconds since 1970-01-01 UTC.
    from: i64,
    to: i64,
    by_site: HashMap<String, SiteSeries>,
    /// What became of each reading, once weighed.
    uses: Vec<ReadingUse>,
    count: usize,
    /// Each site with a reading that counts, once weighed.
    pub sites: HashMap<String, SiteRunTime>,
}

impl RunReadings {
    pub fn new(from: i64, to: i64) -> RunReadings {
        RunReadings {
            from,
            to,
            by_site: HashMap::new(),
            uses: Vec::new(),
            count: 0,
            sites: HashMap::new(),
        }
    }

    /// Adds a reading taken at an instant, or on a date when `date`, the instant being the day's first.
    pub fn add(
        &mut self,
        dataset: usize,
        site: &str,
        equipment: Option<String>,
        at: i64,
        date: bool,
        state: RunState,
    ) {
        if !self.by_site.contains_key(site) {
            self.by_site.insert(site.to_string(), SiteSeries::default());
        }
        let Some(s) = self.by_site.get_mut(site) else {
            return;
        };
        let series = match equipment {
            Some(name) => s.equipment.entry(name).or_default(),
            None => s.own.entry(dataset).or_default(),
        };
        series.push(Reading {
            index: self.count,
            at,
            date,
            state,
        });
        self.count += 1;
    }

    /// Works out the time each reading held for and the time each site ran, once every reading is
    /// added.
    pub fn weigh(&mut self) {
        self.uses = vec![ReadingUse::Held(0); self.count];
        for (site, s) in std::mem::take(&mut self.by_site) {
            let mut known: Vec<Vec<Span>> = Vec::new();
            let own = own_series(s.own.into_values().collect());
            for series in s.equipment.into_values().chain(own) {
                if let Some(spans) = self.hold(series) {
                    known.push(spans);
                }
            }
            if !known.is_empty() {
                self.sites.insert(site, run_time(&known));
            }
        }
    }

    /// What became of the reading added `i`th, from 0.
    pub fn used(&self, i: usize) -> ReadingUse {
        self.uses[i]
    }

    /// Works out how long each of a series' readings holds in the period, and gives the time it is
    /// known to run or to be stopped, in time order; None when none of its readings counts.
    fn hold(&mut self, mut s: Series) -> Option<Vec<Span>> {
        // In time order, those at one time in the order they were added.
        s.sort_by_key(|r| (r.at, r.index));
        let mut spans: Vec<Span> = Vec::new();
        let mut counted = false;
        for (k, r) in s.iter().enumerate() {
            let next = s.get(k + 1).map(|n| n.at);
            let until = if r.date {
                let day_end = r.at + MS_PER_DAY;
                next.map_or(day_end, |n| n.min(day_end))
            } else {
                next.unwrap_or(r.at)
            };
            let from = r.at.max(self.from);
            let to = until.min(self.to);
            if to <= from && (r.at < self.from || r.at >= self.to) {
                self.uses[r.index] = ReadingUse::LeftOut("outside-period");
                continue;
            }
            if next == Some(r.at) {
                self.uses[r.index] = ReadingUse::LeftOut("same-time");
                continue;
            }
            counted = true;
            if to <= from {
                continue;
            }
            self.uses[r.index] = ReadingUse::Held(to - from);
            if r.state == RunState::Unknown {
                continue;
            }
            let running = r.state == RunState::Running;
            match spans.last_mut() {
                Some(last) if last.running == running && last.to == from => last.to = to,
                _ => spans.push(Span { running, from, to }),
            }
        }
        counted.then_some(spans)
    }
}

/// The series of a site's own readings, given by dataset: one when each dataset's readings end by
/// the time the next one's start, and otherwise each dataset's (ownSeries).
fn own_series(by_dataset: Vec<Series>) -> Vec<Series> {
    if by_dataset.len() < 2 {
        return by_dataset;
    }
    let mut ends: Vec<(i64, i64)> = by_dataset
        .iter()
        .filter_map(|s| {
            let first = s.iter().map(|r| r.at).min()?;
            let last = s.iter().map(|r| r.at).max()?;
            Some((first, last))
        })
        .collect();
    ends.sort_unstable();
    if ends.windows(2).any(|w| w[1].0 < w[0].1) {
        return by_dataset;
    }
    vec![by_dataset.into_iter().flatten().collect()]
}

/// The time any of a site's series runs, and the time all of them are stopped (runTime).
fn run_time(series: &[Vec<Span>]) -> SiteRunTime {
    let mut edges: Vec<(i64, i64, i64)> = Vec::new();
    for s in series.iter().flatten() {
        let (running, stopped) = if s.running { (1, 0) } else { (0, 1) };
        edges.push((s.from, running, stopped));
        edges.push((s.to, -running, -stopped));
    }
    edges.sort_unstable_by_key(|e| e.0);
    let all = series.len() as i64;
    let mut time = SiteRunTime::default();
    let (mut running, mut stopped, mut at) = (0, 0, 0);
    for (to, r, s) in edges {
        if running > 0 {
            time.running += to - at;
        } else if stopped == all {
            time.stopped += to - at;
        }
        running += r;
        stopped += s;
        at = to;
    }
    time
}

#[cfg(test)]
mod tests {
    use super::RunState::{Running, Stopped, Unknown};
    use super::*;
    use serde_json::json;

    const HOUR: i64 = 3_600_000;

    /// A reading: its dataset, site, equipment, hour, what it says and whether it is a date's.
    type R = (
        usize,
        &'static str,
        Option<&'static str>,
        i64,
        RunState,
        bool,
    );

    /// Each reading's use, in hours or as the reason it is left out, and each site's hours running
    /// and stopped, over ten days.
    fn weigh(readings: &[R]) -> (Vec<Value>, HashMap<String, (i64, i64)>) {
        let mut all = RunReadings::new(0, 240 * HOUR);
        for &(dataset, site, equipment, hour, state, date) in readings {
            all.add(
                dataset,
                site,
                equipment.map(String::from),
                hour * HOUR,
                date,
                state,
            );
        }
        all.weigh();
        let uses = (0..readings.len())
            .map(|i| match all.used(i) {
                ReadingUse::Held(ms) => json!(ms / HOUR),
                ReadingUse::LeftOut(why) => json!(why),
            })
            .collect();
        let hours = all
            .sites
            .iter()
            .map(|(site, t)| (site.clone(), (t.running / HOUR, t.stopped / HOUR)))
            .collect();
        (uses, hours)
    }

    fn hours(list: &[(&str, i64, i64)]) -> HashMap<String, (i64, i64)> {
        list.iter()
            .map(|(s, r, t)| (s.to_string(), (*r, *t)))
            .collect()
    }

    /// The cases of methane/signals.test.ts, each worked out by hand there.
    #[test]
    fn weighs_readings_as_the_typescript_engine_does() {
        let k = Some("K-101");
        let l = Some("K-102");
        // Held until the next one, the last for no time.
        let (uses, h) = weigh(&[
            (0, "North", k, 0, Running, false),
            (0, "North", k, 5, Stopped, false),
            (0, "North", k, 12, Unknown, false),
            (0, "North", k, 20, Running, false),
            (0, "North", k, 100, Running, false),
        ]);
        assert_eq!(json!(uses), json!([5, 7, 8, 80, 0]));
        assert_eq!(h, hours(&[("North", 85, 7)]));
        // Running while any runs, stopped only while all is.
        let (_, h) = weigh(&[
            (0, "North", k, 0, Running, false),
            (0, "North", k, 10, Stopped, false),
            (0, "North", k, 30, Stopped, false),
            (0, "North", l, 5, Running, false),
            (0, "North", l, 20, Stopped, false),
            (0, "North", l, 25, Stopped, false),
            (0, "South", k, 0, Stopped, false),
            (0, "South", k, 3, Stopped, false),
        ]);
        assert_eq!(h, hours(&[("North", 20, 5), ("South", 0, 3)]));
        // The last of the readings at one time, in the order they are given.
        let (uses, h) = weigh(&[
            (0, "North", k, 0, Stopped, false),
            (0, "North", k, 0, Running, false),
            (0, "North", k, 4, Stopped, false),
            (1, "North", k, 4, Running, false),
            (1, "North", k, 6, Running, false),
        ]);
        assert_eq!(json!(uses), json!(["same-time", 4, "same-time", 2, 0]));
        assert_eq!(h, hours(&[("North", 6, 0)]));
        // The part of a hold in the period; a site no reading of which reaches it has no time.
        let (uses, h) = weigh(&[
            (0, "North", k, -100, Running, false),
            (0, "North", k, -50, Running, false),
            (0, "North", k, 10, Stopped, false),
            (0, "North", k, 230, Running, false),
            (0, "North", k, 300, Stopped, false),
            (0, "North", l, -1, Stopped, false),
            (0, "North", l, -1, Running, false),
            (0, "North", l, 2, Stopped, false),
            (0, "North", l, 240, Running, false),
            (0, "West", Some("K-1"), -20, Running, false),
            (0, "West", Some("K-1"), 0, Running, false),
            (0, "East", Some("K-1"), -20, Running, false),
            (0, "East", Some("K-1"), -10, Running, false),
        ]);
        let out = "outside-period";
        assert_eq!(
            json!(uses),
            json!([out, 10, 220, 10, out, out, 2, 238, out, out, 0, out, out])
        );
        assert_eq!(h, hours(&[("North", 20, 220), ("West", 0, 0)]));
        // A date holds for its day, or until a later reading that day.
        let (uses, h) = weigh(&[
            (0, "North", None, 0, Running, true),
            (0, "North", None, 24, Stopped, true),
            (0, "North", None, 72, Running, true),
        ]);
        assert_eq!(json!(uses), json!([24, 24, 24]));
        assert_eq!(h, hours(&[("North", 48, 24)]));
        let (uses, h) = weigh(&[
            (0, "North", k, 0, Running, true),
            (1, "North", k, 6, Stopped, false),
            (1, "North", k, 8, Stopped, false),
        ]);
        assert_eq!(json!(uses), json!([6, 2, 0]));
        assert_eq!(h, hours(&[("North", 6, 2)]));
    }

    #[test]
    fn a_sites_own_readings_are_one_record_only_when_its_datasets_follow_one_another() {
        let (uses, h) = weigh(&[
            (0, "North", None, 10, Running, false),
            (0, "North", None, 20, Stopped, false),
            (0, "North", None, 30, Stopped, false),
            (1, "North", None, 0, Stopped, false),
            (1, "North", None, 10, Stopped, false),
        ]);
        assert_eq!(json!(uses), json!(["same-time", 10, 0, 10, 10]));
        assert_eq!(h, hours(&[("North", 0, 30)]));
        let (uses, h) = weigh(&[
            (0, "North", None, 0, Running, false),
            (0, "North", None, 10, Stopped, false),
            (0, "North", None, 20, Stopped, false),
            (1, "North", None, 5, Stopped, false),
            (1, "North", None, 15, Running, false),
            (1, "North", None, 25, Stopped, false),
        ]);
        assert_eq!(json!(uses), json!([10, 10, 0, 10, 10, 0]));
        assert_eq!(h, hours(&[("North", 20, 5)]));
        // A record that names its equipment is apart from the site's own.
        let (_, h) = weigh(&[
            (0, "North", None, 0, Stopped, false),
            (0, "North", None, 8, Stopped, false),
            (1, "North", Some("K-101"), 8, Running, false),
            (1, "North", Some("K-101"), 9, Stopped, false),
        ]);
        assert_eq!(h, hours(&[("North", 1, 0)]));
    }

    #[test]
    fn a_reading_says_what_its_condition_says_of_it() {
        let states = Condition::of(
            &json!({ "test": "states", "running": ["Running", "1", "true"], "stopped": ["Stopped", "0"] }),
        );
        for (v, says) in [
            (json!(" Running "), Running),
            (json!("running"), Unknown),
            (json!("Stopped"), Stopped),
            (json!("Tripped"), Unknown),
            (json!("  "), Unknown),
            (Value::Null, Unknown),
            (json!(1.0), Running),
            (json!(0.0), Stopped),
            (json!(true), Running),
            (json!(false), Unknown),
        ] {
            assert_eq!(states.state_of(&v), says, "{v}");
        }
        for (test, at_499, at_500, at_501) in [
            ("above", Stopped, Stopped, Running),
            ("at-least", Stopped, Running, Running),
            ("below", Running, Stopped, Stopped),
            ("at-most", Running, Running, Stopped),
        ] {
            let c = Condition::of(&json!({ "test": test, "value": 500, "unit": "kW" }));
            assert_eq!(c.state_of(&json!(499.0)), at_499, "{test}");
            assert_eq!(c.state_of(&json!(500.0)), at_500, "{test}");
            assert_eq!(c.state_of(&json!(501.0)), at_501, "{test}");
            assert_eq!(c.state_of(&Value::Null), Unknown, "{test}");
        }
    }
}
