//! The issues register (SAD section 7.7), as the TypeScript issues-state.ts and queries.ts: issues
//! grouped per (rule, dataset, columns), with flagged, current and accepted rows and the dataset's
//! excluded rows, from which the counts and the status follow.

use crate::error::{EngineError, Result, Text};
use crate::rules::{Draft, PackSet, RowSet, Rule};
use crate::tx;
use serde_json::{Value, json};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};

const MAX_OPEN_RANGES: usize = 1000;

pub struct IssueState {
    pub id: String,
    pub draft: Draft,
    pub flagged: RowSet,
    pub current: RowSet,
    pub accepted: RowSet,
    pub present: bool,
    pub accepted_whole: bool,
    pub comments: Vec<Value>,
    /// Who the issue is assigned to (issue.assign), by name.
    pub assignee: Option<String>,
    pub first_seen_seq: u64,
    pub last_checked_seq: u64,
    /// The issue.accept entry that decided each accepted row, for drill-down.
    pub decided_by: HashMap<u64, u64>,
}

/// Merges a check run's drafts: issues it raised are updated, issues it did not raise are no
/// longer flagged (mergeCheckRun).
pub fn merge_check_run(issues: &mut Vec<IssueState>, drafts: Vec<Draft>, seq: u64, n: u64) {
    let mut seen = Vec::new();
    for d in drafts {
        let id = d.issue_id();
        seen.push(id.clone());
        let rows = d.rows.clone();
        match issues.iter_mut().find(|s| s.id == id) {
            Some(st) => {
                st.flagged = st.flagged.union(&rows);
                st.current = rows;
                st.draft = d;
                st.present = true;
                st.last_checked_seq = seq;
            }
            None => issues.push(IssueState {
                id,
                flagged: rows.clone(),
                current: rows,
                draft: d,
                accepted: RowSet::new(n),
                present: true,
                accepted_whole: false,
                comments: Vec::new(),
                assignee: None,
                first_seen_seq: seq,
                last_checked_seq: seq,
                decided_by: HashMap::new(),
            }),
        }
    }
    for st in issues.iter_mut().filter(|s| !seen.contains(&s.id)) {
        st.current = RowSet::new(n);
        st.present = false;
        st.last_checked_seq = seq;
    }
}

/// An issue as a project file's issues cache keeps it (decision D-13): everything needed to give it
/// back exactly as the check runs left it, so a reopened project need not run them again. A row set
/// equal to the current rows, as the flagged rows and the draft's rows usually are, is written as
/// `{ sameAs: "current" }` rather than a second time.
pub fn to_cache(st: &IssueState) -> Value {
    let d = &st.draft;
    let same = |set: &RowSet| {
        if *set == st.current {
            json!({ "sameAs": "current" })
        } else {
            set.to_cache()
        }
    };
    json!({
        "id": st.id,
        "ruleId": d.rule_id,
        "ruleVersion": d.rule_version,
        "packId": d.pack_id,
        "severity": d.severity,
        "category": d.category,
        "datasetId": d.dataset_id,
        "columns": d.columns,
        "scope": d.scope,
        "message": d.message,
        "messageText": d.message_text,
        "detail": d.detail,
        "rows": same(&d.rows),
        "flagged": same(&st.flagged),
        "current": st.current.to_cache(),
        "accepted": same(&st.accepted),
        "present": st.present,
        "acceptedWhole": st.accepted_whole,
        "comments": st.comments,
        "assignee": st.assignee,
        "firstSeenSeq": st.first_seen_seq,
        "lastCheckedSeq": st.last_checked_seq,
        "decidedBy": decided_groups(st),
    })
}

/// The accepted rows grouped by the entry that decided them, in entry order.
fn decided_groups(st: &IssueState) -> Vec<Value> {
    let mut by_seq: BTreeMap<u64, RowSet> = BTreeMap::new();
    for (&row, &seq) in &st.decided_by {
        by_seq
            .entry(seq)
            .or_insert_with(|| RowSet::new(st.accepted.capacity()))
            .insert(row);
    }
    by_seq
        .into_iter()
        .map(|(seq, rows)| json!({ "seq": seq, "rows": rows.to_cache() }))
        .collect()
}

/// Whether `v` is a template and its values as the protocol carries them (isEngineText).
fn is_engine_text(v: &Value) -> bool {
    v["template"].is_string()
        && v["values"]
            .as_array()
            .is_some_and(|vs| vs.iter().all(|x| x.is_string() || is_engine_text(x)))
}

/// An issue of a dataset of `n` rows from its cached form, or None when the form is not one, or its
/// ID is not the one its rule, dataset and columns give.
pub fn from_cache(v: &Value, n: u64) -> Option<IssueState> {
    let text = |k: &str| v[k].as_str().map(String::from);
    let current = RowSet::from_cache(&v["current"], n)?;
    let set = |k: &str| {
        if v[k]["sameAs"] == "current" {
            Some(current.clone())
        } else {
            RowSet::from_cache(&v[k], n)
        }
    };
    let scope = match v["scope"].as_str()? {
        "rows" => "rows",
        "column" => "column",
        "dataset" => "dataset",
        _ => return None,
    };
    let draft = Draft {
        rule_id: text("ruleId")?,
        rule_version: text("ruleVersion")?,
        pack_id: text("packId")?,
        severity: text("severity")?,
        category: text("category")?,
        dataset_id: text("datasetId")?,
        columns: v["columns"]
            .as_array()?
            .iter()
            .map(|c| c.as_str().map(String::from))
            .collect::<Option<Vec<_>>>()?,
        scope,
        rows: set("rows")?,
        message: text("message")?,
        // Caches written before issue texts were translated hold none.
        message_text: Some(v["messageText"].clone()).filter(is_engine_text),
        detail: Some(v["detail"].clone()).filter(|d| !d.is_null()),
    };
    let id = text("id")?;
    if id != draft.issue_id() {
        return None;
    }
    Some(IssueState {
        id,
        draft,
        flagged: set("flagged")?,
        accepted: set("accepted")?,
        current,
        present: v["present"].as_bool()?,
        accepted_whole: v["acceptedWhole"].as_bool()?,
        comments: v["comments"].as_array()?.clone(),
        // Caches written before assignment hold none.
        assignee: v["assignee"].as_str().map(String::from),
        first_seen_seq: v["firstSeenSeq"].as_u64()?,
        last_checked_seq: v["lastCheckedSeq"].as_u64()?,
        decided_by: {
            let mut map = HashMap::new();
            for group in v["decidedBy"].as_array()? {
                let seq = group["seq"].as_u64()?;
                for row in RowSet::from_cache(&group["rows"], n)?.iter() {
                    map.insert(row, seq);
                }
            }
            map
        },
    })
}

struct Counts {
    flagged: u64,
    open: u64,
    accepted: u64,
    excluded: u64,
    fixed: u64,
}

fn counts(st: &IssueState, excluded: &RowSet) -> Counts {
    if st.draft.scope != "rows" {
        return Counts {
            flagged: 1,
            open: u64::from(st.present && !st.accepted_whole),
            accepted: u64::from(st.present && st.accepted_whole),
            excluded: 0,
            fixed: u64::from(!st.present),
        };
    }
    let current = st.current.minus(excluded);
    Counts {
        flagged: st.flagged.count(),
        open: current.minus(&st.accepted).count(),
        accepted: current.intersect(&st.accepted).count(),
        excluded: st.flagged.intersect(excluded).count(),
        fixed: st.flagged.minus(&st.current).minus(excluded).count(),
    }
}

/// The rows still open in the issue: flagged by the latest run, neither excluded nor accepted.
pub fn open_rows(st: &IssueState, excluded: &RowSet) -> RowSet {
    st.current.minus(excluded).minus(&st.accepted)
}

fn status(c: &Counts) -> &'static str {
    if c.open == 0 {
        "resolved"
    } else if c.accepted == 0 && c.excluded == 0 && c.fixed == 0 {
        "open"
    } else {
        "partly_resolved"
    }
}

/// Puts the rule's title, the draft's message, and the rule's explanation and source in `issue`,
/// each followed by its template for the interface to translate (issueTexts, UI-09, SAD decision
/// D-29); the rule's own text is its template. Without its rule, an issue is titled by its rule
/// ID, which is not translated.
pub fn issue_texts(rule: Option<&Rule>, d: &Draft, issue: &mut Value) {
    match rule {
        Some(r) => Text::fixed(&r.title).put(issue, "title"),
        None => issue["title"] = json!(d.rule_id),
    }
    issue["message"] = json!(d.message);
    if let Some(t) = &d.message_text {
        issue["messageText"] = t.clone();
    }
    match rule {
        Some(r) => {
            Text::fixed(&r.explanation).put(issue, "explanation");
            Text::fixed(&r.source).put(issue, "source");
        }
        None => {
            issue["explanation"] = json!("");
            issue["source"] = json!("");
        }
    }
}

/// Adds `tail`'s members to the object `v`, after its own.
pub fn extend(v: &mut Value, tail: Value) {
    if let (Some(o), Value::Object(t)) = (v.as_object_mut(), tail) {
        o.extend(t);
    }
}

/// The issue as the protocol carries it (toIssue), given its dataset's excluded rows and the
/// project's packs, which hold the rule's title, explanation and source.
pub fn to_issue(st: &IssueState, excluded: &RowSet, packs: &PackSet) -> Value {
    let rule = packs.find_rule(&st.draft.rule_id).map(|(_, r)| r);
    let c = counts(st, excluded);
    let open_rows = if st.draft.scope == "rows" {
        open_rows(st, excluded).to_ranges(MAX_OPEN_RANGES)
    } else {
        json!({ "count": 0, "ranges": [] })
    };
    let d = &st.draft;
    let mut issue = json!({
        "id": st.id,
        "ruleId": d.rule_id,
        "ruleVersion": d.rule_version,
        "packId": d.pack_id,
        "severity": d.severity,
        "category": d.category,
        "datasetId": d.dataset_id,
        "columns": d.columns,
        "scope": d.scope,
    });
    issue_texts(rule, d, &mut issue);
    extend(
        &mut issue,
        json!({
        "status": status(&c),
        "counts": {
            "flagged": c.flagged,
            "open": c.open,
            "accepted": c.accepted,
            "excluded": c.excluded,
            "fixed": c.fixed,
        },
        "openRows": open_rows,
        "comments": st.comments,
        "assignee": st.assignee,
        "firstSeenSeq": st.first_seen_seq,
        "lastCheckedSeq": st.last_checked_seq,
        }),
    );
    issue
}

/// The state of one flagged row (occurrenceState).
pub fn occurrence_state(st: &IssueState, excluded: &RowSet, row: u64) -> &'static str {
    if excluded.contains(row) {
        "excluded"
    } else if !st.current.contains(row) {
        "fixed"
    } else if st.accepted.contains(row) {
        "accepted"
    } else {
        "open"
    }
}

fn severity_rank(s: &str) -> i32 {
    match s {
        "error" => 3,
        "warning" => 2,
        _ => 1,
    }
}

/// An issue listed with the names of its columns, for filtering and sorting.
pub struct Listed {
    pub issue: Value,
    pub names: String,
}

/// Whether an issue passes the query's filters (queries.ts matches).
pub fn matches(l: &Listed, q: &Value, root: &dyn Fn(&str) -> String) -> bool {
    let i = &l.issue;
    let in_list = |key: &str, field: &str| {
        q[key]
            .as_array()
            .is_none_or(|a| a.is_empty() || a.iter().any(|x| *x == i[field]))
    };
    if !in_list("severity", "severity") || !in_list("status", "status") {
        return false;
    }
    if !q["ruleId"].is_null() && q["ruleId"] != i["ruleId"] {
        return false;
    }
    if let Some(states) = q["delta"].as_array().filter(|a| !a.is_empty())
        && !states.contains(&i["delta"]["state"])
    {
        return false;
    }
    if let Some(col) = q["columnId"].as_str() {
        // A converted column and its source are the same column for the filter.
        let wanted = root(col);
        let has = i["columns"].as_array().is_some_and(|cs| {
            cs.iter()
                .filter_map(Value::as_str)
                .any(|c| c == col || root(c) == wanted)
        });
        if !has {
            return false;
        }
    }
    let text = q["text"].as_str().unwrap_or("").trim().to_lowercase();
    if text.is_empty() {
        return true;
    }
    let field = |k: &str| i[k].as_str().unwrap_or("").to_lowercase();
    [
        field("title"),
        field("message"),
        field("ruleId"),
        l.names.to_lowercase(),
    ]
    .iter()
    .any(|s| s.contains(&text))
}

/// Sorts issues by the query's sort key, ties broken by severity, rule and ID (issueOrder).
pub fn sort(list: &mut [Listed], sort: &Value) -> Result<()> {
    let key = match sort {
        Value::Null => "severity",
        Value::String(s) if matches!(s.as_str(), "severity" | "rule" | "count" | "column") => {
            s.as_str()
        }
        other => {
            return Err(EngineError::invalid(
                tx!("The issue sort {} does not exist.", other),
                tx!("Sort by one of: severity, rule, count, column."),
            ));
        }
    };
    let text = |l: &Listed, k: &str| l.issue[k].as_str().unwrap_or("").to_string();
    let by_severity = |a: &Listed, b: &Listed| {
        severity_rank(&text(b, "severity")).cmp(&severity_rank(&text(a, "severity")))
    };
    let by_rule = |a: &Listed, b: &Listed| text(a, "ruleId").cmp(&text(b, "ruleId"));
    let primary = |a: &Listed, b: &Listed| -> Ordering {
        match key {
            "rule" => by_rule(a, b),
            "count" => {
                let open = |l: &Listed| l.issue["counts"]["open"].as_u64().unwrap_or(0);
                open(b).cmp(&open(a))
            }
            "column" => a.names.cmp(&b.names),
            _ => by_severity(a, b),
        }
    };
    list.sort_by(|a, b| {
        primary(a, b)
            .then_with(|| by_severity(a, b))
            .then_with(|| by_rule(a, b))
            .then_with(|| text(a, "id").cmp(&text(b, "id")))
    });
    Ok(())
}

#[cfg(test)]
mod cache_tests {
    use super::*;

    fn draft(rows: RowSet) -> Draft {
        Draft {
            rule_id: "TW-TIME-007".into(),
            rule_version: "1.0.0".into(),
            pack_id: "tracewell.generic-dq".into(),
            severity: "warning".into(),
            category: "time".into(),
            dataset_id: "d1".into(),
            columns: vec!["c4".into()],
            scope: "rows",
            rows,
            message: "3 spikes".into(),
            message_text: Some(json!({ "template": "{0} spikes", "values": ["3"] })),
            detail: Some(json!({ "examples": [1, 2] })),
        }
    }

    fn rows(n: u64, rows: &[u64]) -> RowSet {
        let mut set = RowSet::new(n);
        for &r in rows {
            set.insert(r);
        }
        set
    }

    #[test]
    fn issues_survive_the_cache_with_shared_row_sets_written_once() {
        let n = 100;
        let mut issues = Vec::new();
        merge_check_run(&mut issues, vec![draft(rows(n, &[3, 4, 50]))], 5, n);
        merge_check_run(&mut issues, vec![draft(rows(n, &[4, 60]))], 9, n);
        let st = &issues[0];
        let cached = to_cache(st);
        assert_eq!(cached["rows"], json!({ "sameAs": "current" }));
        assert_eq!(
            cached["flagged"],
            json!({ "ranges": [[3, 4], [50, 50], [60, 60]] })
        );
        assert_eq!(cached["accepted"], json!({ "ranges": [] }));
        let back = from_cache(&cached, n).expect("reads back");
        assert_eq!(to_cache(&back), cached);
        let none = RowSet::new(n);
        assert_eq!(
            to_issue(&back, &none, &PackSet::default()),
            to_issue(st, &none, &PackSet::default())
        );
        assert_eq!((back.first_seen_seq, back.last_checked_seq), (5, 9));

        // Not raised by a later run: no current rows, so the draft's rows are written out.
        merge_check_run(&mut issues, vec![], 12, n);
        let cached = to_cache(&issues[0]);
        assert_eq!(cached["rows"], json!({ "ranges": [[4, 4], [60, 60]] }));
        assert_eq!(cached["accepted"], json!({ "sameAs": "current" }));
        assert_eq!(
            to_issue(
                &from_cache(&cached, n).expect("reads back"),
                &RowSet::new(n),
                &PackSet::default()
            ),
            to_issue(&issues[0], &RowSet::new(n), &PackSet::default())
        );

        let mut wrong = cached.clone();
        wrong["columns"] = json!(["c5"]);
        assert!(
            from_cache(&wrong, n).is_none(),
            "the ID no longer matches its rule, dataset and columns"
        );
        assert!(
            from_cache(&cached, 50).is_none(),
            "a row beyond the dataset"
        );
    }
}
