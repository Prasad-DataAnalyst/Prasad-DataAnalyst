//! The coverage of a reconciliation's sites against the expectations of rule-packs (FR-MET-11,
//! SAD decision D-39), as engine/coverage.ts works it out, in the same order and with the same
//! messages: the coverage rules of the built-in OGMP 2.0 pack, then those of each installed pack in
//! install order, checked over the sites as reconciled, before any investigation's adjustment. A
//! rule finds nothing when the sites meet it.
//!
//! - site_sampling: the inventory's sites (compared or not measured) are one population, and those
//!   measured at site level in the period (compared) its sample. The least share is the first of
//!   the rule's minimums whose size the population does not exceed; a larger population asks for
//!   none. A sample below it is one finding about the sites together.
//! - site_follow_up: a compared site whose gap's 95% range lies above or below zero, measured on
//!   fewer visits than the rule asks for.
//! - site_threshold: a compared site every one of whose site-level measurements is a non-detect,
//!   whose lowest detection threshold is above the site's inventory.
//! - site_screening: a site with screening detections in the period and no site-level measurement.

use serde_json::{Value, json};

use crate::error::Text;
use crate::rules::{Pack, PackSet, Rule, Var, ogmp_pack, rule_text};

/// The most findings a coverage check lists; its count says how many there are
/// (MAX_COVERAGE_FINDINGS).
pub const MAX_COVERAGE_FINDINGS: usize = 1000;

/// What a coverage rule reads of a site: its result, and the lowest detection threshold of its
/// non-detects in kg/h, None when none of its site-level measurements is a non-detect.
pub struct CoverageSite<'a> {
    pub result: &'a Value,
    pub lowest_threshold: Option<f64>,
}

impl CoverageSite<'_> {
    fn name(&self) -> &str {
        self.result["site"].as_str().unwrap_or_default()
    }

    fn status(&self) -> &str {
        self.result["status"].as_str().unwrap_or_default()
    }

    fn count(&self, key: &str) -> u64 {
        self.result[key].as_u64().unwrap_or(0)
    }
}

fn finding(rule: &Rule, site: Option<&str>, vars: &[(&str, Var)]) -> Value {
    let m = rule_text(&rule.message, vars);
    json!({ "site": site, "message": m.text, "messageText": m.json() })
}

fn findings_of(rule: &Rule, sites: &[CoverageSite]) -> Vec<Value> {
    let check = &rule.check;
    match rule.kind() {
        "site_sampling" => {
            let mut count = 0u64;
            let mut measured = 0u64;
            for s in sites {
                match s.status() {
                    "compared" => {
                        count += 1;
                        measured += 1;
                    }
                    "not-measured" => count += 1,
                    _ => {}
                }
            }
            let (count, measured) = (count as f64, measured as f64);
            let minimum = check["minimums"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|m| count <= m["sites"].as_f64().unwrap_or(0.0))
                .and_then(|m| m["percent"].as_f64());
            match minimum {
                Some(minimum) if count > 0.0 && measured * 100.0 < minimum * count => {
                    let needed = (minimum * count / 100.0).ceil();
                    vec![finding(
                        rule,
                        None,
                        &[
                            ("count", Var::Num(count)),
                            ("measured", Var::Num(measured)),
                            ("needed", Var::Num(needed)),
                            ("minimum", Var::Num(minimum)),
                        ],
                    )]
                }
                _ => Vec::new(),
            }
        }
        "site_follow_up" => {
            let min_visits = check["minVisits"].as_f64().unwrap_or(0.0);
            sites
                .iter()
                .filter(|s| {
                    s.status() == "compared"
                        && matches!(s.result["agreement"].as_str(), Some("higher" | "lower"))
                        && (s.count("visits") as f64) < min_visits
                })
                .map(|s| {
                    finding(
                        rule,
                        Some(s.name()),
                        &[
                            ("site", Var::Text(s.name().to_string())),
                            ("visits", Var::Num(s.count("visits") as f64)),
                            ("minVisits", Var::Num(min_visits)),
                        ],
                    )
                })
                .collect()
        }
        "site_threshold" => sites
            .iter()
            .filter_map(|s| {
                let lowest = s.lowest_threshold?;
                let inventory = s.result["inventory"]["value"].as_f64()?;
                let measurements = s.count("measurements");
                (s.status() == "compared"
                    && measurements > 0
                    && s.count("nonDetects") == measurements
                    && lowest > inventory)
                    .then(|| {
                        finding(
                            rule,
                            Some(s.name()),
                            &[
                                ("site", Var::Text(s.name().to_string())),
                                ("threshold", Var::Num(lowest)),
                            ],
                        )
                    })
            })
            .collect(),
        "site_screening" => sites
            .iter()
            .filter(|s| s.count("screening") > 0 && s.count("visits") == 0)
            .map(|s| {
                finding(
                    rule,
                    Some(s.name()),
                    &[
                        ("site", Var::Text(s.name().to_string())),
                        ("count", Var::Num(s.count("screening") as f64)),
                    ],
                )
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// The coverage rules checked over the sites, given in the reconciliation's order
/// (ReconciliationCoverage): the OGMP pack's, then those of the installed packs that hold any.
pub fn coverage_of(packs: &PackSet, sites: &[CoverageSite]) -> Value {
    let mut refs = vec![ogmp_pack().reference()];
    let mut checked: Vec<&Pack> = vec![ogmp_pack()];
    for i in packs.installed() {
        if i.pack.rules.iter().any(Rule::is_coverage) {
            refs.push(json!({
                "id": i.info["id"],
                "version": i.info["version"],
                "sha256": i.info["sha256"],
            }));
            checked.push(&i.pack);
        }
    }
    let mut checks = Vec::new();
    for pack in checked {
        for rule in pack.rules.iter().filter(|r| r.is_coverage()) {
            let mut found = findings_of(rule, sites);
            let count = found.len();
            found.truncate(MAX_COVERAGE_FINDINGS);
            checks.push(json!({
                "packId": pack.id,
                "packVersion": pack.version,
                "ruleId": rule.id,
                "ruleVersion": rule.version,
                "severity": rule.severity,
                "title": rule.title,
                "titleText": Text::fixed(&rule.title).json(),
                "explanation": rule.explanation,
                "explanationText": Text::fixed(&rule.explanation).json(),
                "source": rule.source,
                "sourceText": Text::fixed(&rule.source).json(),
                "findings": found,
                "findingCount": count,
            }));
        }
    }
    json!({ "packs": refs, "checks": checks })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rules::Installed;

    fn site(name: &str, status: &str, over: Value) -> Value {
        let mut v = json!({
            "site": name,
            "status": status,
            "inventory": { "value": 1.0, "low": 0.7, "high": 1.3 },
            "agreement": if status == "compared" { json!("agree") } else { Value::Null },
            "visits": u64::from(status == "compared"),
            "measurements": u64::from(status == "compared"),
            "nonDetects": 0,
            "screening": 0,
        });
        for (k, x) in over.as_object().into_iter().flatten() {
            v[k] = x.clone();
        }
        v
    }

    fn population(count: usize, measured: usize) -> Vec<Value> {
        (0..count)
            .map(|i| {
                let status = if i < measured {
                    "compared"
                } else {
                    "not-measured"
                };
                site(&format!("S{i}"), status, json!({}))
            })
            .collect()
    }

    fn covered(packs: &PackSet, results: &[Value], lowest: &[Option<f64>]) -> Value {
        let sites: Vec<CoverageSite> = results
            .iter()
            .enumerate()
            .map(|(i, result)| CoverageSite {
                result,
                lowest_threshold: lowest.get(i).copied().flatten(),
            })
            .collect();
        coverage_of(packs, &sites)
    }

    fn messages(c: &Value, rule_id: &str) -> Vec<String> {
        let check = c["checks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["ruleId"] == rule_id)
            .unwrap();
        check["findings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["message"].as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn the_sampling_rule_asks_for_the_share_matrix_1_asks_for_and_none_past_1000_sites() {
        let none = PackSet::default();
        let sampling = |count, measured| {
            messages(
                &covered(&none, &population(count, measured), &[]),
                "TW-OGMP-001",
            )
        };
        let short = |measured: u64, count: u64, needed: u64, minimum: u64| {
            vec![format!(
                "Sites measured at site level in the period: {measured} of the {count} in the inventory, fewer than the {needed} that {minimum}% of them makes."
            )]
        };
        assert_eq!(sampling(9, 0), short(0, 9, 1, 10));
        assert!(sampling(9, 1).is_empty());
        assert_eq!(sampling(10, 0), short(0, 10, 1, 10));
        assert!(sampling(10, 1).is_empty());
        assert_eq!(sampling(100, 9), short(9, 100, 10, 10));
        assert!(sampling(100, 10).is_empty());
        assert_eq!(sampling(101, 5), short(5, 101, 6, 5));
        assert!(sampling(101, 6).is_empty());
        assert_eq!(sampling(1000, 49), short(49, 1000, 50, 5));
        assert!(sampling(1000, 50).is_empty());
        assert!(sampling(1001, 0).is_empty());
        assert!(sampling(0, 0).is_empty());
        let c = covered(&none, &population(2, 0), &[]);
        assert_eq!(
            c["checks"][0]["findings"][0],
            json!({
                "site": null,
                "message": "Sites measured at site level in the period: 0 of the 2 in the inventory, fewer than the 1 that 10% of them makes.",
                "messageText": {
                    "template": "Sites measured at site level in the period: {0} of the {1} in the inventory, fewer than the {2} that {3}% of them makes.",
                    "values": ["0", "2", "1", "10"],
                },
            })
        );
    }

    #[test]
    fn the_site_rules_find_follow_ups_silent_thresholds_and_screening_alone() {
        let silent = json!({ "measurements": 3, "nonDetects": 3, "inventory": { "value": 1.5, "low": 1.0, "high": 2.0 } });
        let results = vec![
            site("Higher once", "compared", json!({ "agreement": "higher" })),
            site(
                "Lower twice",
                "compared",
                json!({ "agreement": "lower", "visits": 2 }),
            ),
            site("Above", "compared", silent.clone()),
            site("At", "compared", silent),
            site(
                "Pad 12",
                "screening-only",
                json!({ "inventory": null, "screening": 3 }),
            ),
            site("Screened", "compared", json!({ "screening": 1 })),
        ];
        let lowest = [None, None, Some(2.5), Some(1.5), None, None];
        let c = covered(&PackSet::default(), &results, &lowest);
        assert_eq!(
            messages(&c, "TW-OGMP-002"),
            vec![
                "Higher once: the gap's 95% range does not include zero, and the site was measured on fewer than 2 visits in the period."
            ]
        );
        assert_eq!(
            messages(&c, "TW-OGMP-003"),
            vec![
                "Above: every site-level measurement in the period is a non-detect, and the lowest detection threshold among them, 2.5 kg/h, is above the site's inventory."
            ]
        );
        assert_eq!(
            messages(&c, "TW-OGMP-004"),
            vec![
                "Pad 12 has detections by screening in the period, but no site-level measurement."
            ]
        );
        assert_eq!(c["packs"], json!([ogmp_pack().reference()]));
        assert_eq!(c["checks"][3]["titleText"]["values"], json!([]));
    }

    #[test]
    fn a_check_lists_at_most_1000_findings_and_counts_them_all() {
        let many: Vec<Value> = (0..=MAX_COVERAGE_FINDINGS)
            .map(|i| {
                site(
                    &format!("Pad {i}"),
                    "screening-only",
                    json!({ "screening": 1 }),
                )
            })
            .collect();
        let c = covered(&PackSet::default(), &many, &[]);
        assert_eq!(
            c["checks"][3]["findings"].as_array().unwrap().len(),
            MAX_COVERAGE_FINDINGS
        );
        assert_eq!(c["checks"][3]["findingCount"], MAX_COVERAGE_FINDINGS + 1);
    }

    #[test]
    fn an_installed_packs_coverage_rules_come_after_the_ogmp_packs() {
        let rule = |id: &str, check: Value, message: &str| {
            json!({
                "id": id, "version": "1.0.0", "title": format!("Coverage {id}"),
                "category": "completeness", "severity": "error", "appliesTo": { "dataset": true },
                "check": check, "message": message,
                "explanation": "What the operator standard MR-7 asks for.", "source": "MR-7, section 2",
            })
        };
        let pack = |id: &str, rules: Vec<Value>| {
            let info = json!({ "id": id, "version": "2.0.0", "title": id, "sha256": format!("{id}-sha"),
                "publisher": "ACME Ltd", "keyId": "k1", "rules": rules.len() });
            Installed::new(
                info,
                json!({ "id": id, "version": "2.0.0", "title": id, "source": "ACME", "rules": rules }),
            )
        };
        let mut packs = PackSet::default();
        packs.install(pack(
            "acme.coverage",
            vec![
                rule("ACME-C1", json!({ "kind": "not_null" }), "Not a coverage rule."),
                rule(
                    "ACME-C2",
                    json!({ "kind": "site_sampling", "minimums": [{ "sites": 1000, "percent": 50 }] }),
                    "{measured} of {count}, under {needed} ({minimum}%).",
                ),
                rule(
                    "ACME-C3",
                    json!({ "kind": "site_follow_up", "minVisits": 3 }),
                    "{site}: {visits} of {minVisits} visits.",
                ),
            ],
        ));
        packs.install(pack(
            "acme.plain",
            vec![rule(
                "ACME-P1",
                json!({ "kind": "not_null" }),
                "Not a coverage rule.",
            )],
        ));
        let results = vec![
            site(
                "A",
                "compared",
                json!({ "agreement": "higher", "visits": 2 }),
            ),
            site("B", "not-measured", json!({})),
            site("C", "not-measured", json!({})),
        ];
        let c = covered(&packs, &results, &[]);
        assert_eq!(
            c["packs"],
            json!([
                ogmp_pack().reference(),
                { "id": "acme.coverage", "version": "2.0.0", "sha256": "acme.coverage-sha" },
            ])
        );
        let ids: Vec<&str> = c["checks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x["ruleId"].as_str().unwrap())
            .collect();
        assert_eq!(
            ids,
            [
                "TW-OGMP-001",
                "TW-OGMP-002",
                "TW-OGMP-003",
                "TW-OGMP-004",
                "ACME-C2",
                "ACME-C3"
            ]
        );
        assert_eq!(messages(&c, "ACME-C2"), vec!["1 of 3, under 2 (50%)."]);
        assert_eq!(messages(&c, "ACME-C3"), vec!["A: 2 of 3 visits."]);
        assert!(messages(&c, "TW-OGMP-001").is_empty());
        assert!(messages(&c, "TW-OGMP-002").is_empty());
        assert_eq!(c["checks"][5]["packId"], "acme.coverage");
        assert_eq!(c["checks"][5]["severity"], "error");
    }
}
