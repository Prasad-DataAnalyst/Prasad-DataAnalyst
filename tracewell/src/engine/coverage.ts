/**
 * The coverage of a reconciliation's sites against the expectations of rule-packs (FR-MET-11,
 * SAD decision D-39): the coverage rules of the built-in OGMP 2.0 pack, then those of each
 * installed pack in install order, checked over the sites as reconciled, before any
 * investigation's adjustment. A rule finds nothing when the sites meet it.
 *
 * - site_sampling: the inventory's sites (compared or not measured) are one population, and those
 *   measured at site level in the period (compared) its sample. The least share is the first of
 *   the rule's minimums whose size the population does not exceed; a larger population asks for
 *   none. A sample below it is one finding about the sites together.
 * - site_follow_up: a compared site whose gap's 95% range lies above or below zero, measured on
 *   fewer visits than the rule asks for.
 * - site_threshold: a compared site every one of whose site-level measurements is a non-detect,
 *   whose lowest detection threshold is above the site's inventory.
 * - site_screening: a site with screening detections in the period and no site-level measurement.
 *
 * coverage.rs does the same, in the same order, with the same messages.
 */
import {
  MAX_COVERAGE_FINDINGS,
  isCoverageKind,
  textOf,
  type CoverageCheck,
  type CoverageFinding,
  type EngineText,
  type ReconciliationCoverage,
  type ReconciliationSite,
  type RuleDef,
  type RulePack,
  type RulePackRef,
} from '@tw/model';
import { BUILTIN_PACK_JSON, OGMP_COVERAGE, rulePackRef, ruleText, type MessageVar } from '@tw/rules';
import type { ProjectState } from './state';

/** What a coverage rule reads of a site: its result, and the lowest detection threshold of its non-detects. */
export interface CoverageSite {
  result: ReconciliationSite;
  /** In kg/h; null when none of its site-level measurements is a non-detect. */
  lowestThreshold: number | null;
}

/** A rule's own text as its template, with no values. */
function own(text: string): EngineText {
  return { template: text, values: [] };
}

function finding(rule: RuleDef, site: string | null, vars: Record<string, MessageVar>): CoverageFinding {
  const m = ruleText(rule.message, vars);
  return { site, message: m.text, messageText: textOf(m) };
}

function findingsOf(rule: RuleDef, sites: readonly CoverageSite[]): CoverageFinding[] {
  const check = rule.check;
  switch (check.kind) {
    case 'site_sampling': {
      let count = 0;
      let measured = 0;
      for (const { result } of sites) {
        if (result.status !== 'compared' && result.status !== 'not-measured') continue;
        count++;
        if (result.status === 'compared') measured++;
      }
      const minimum = check.minimums.find((m) => count <= m.sites)?.percent;
      if (count === 0 || minimum === undefined || measured * 100 >= minimum * count) return [];
      const needed = Math.ceil((minimum * count) / 100);
      return [finding(rule, null, { count, measured, needed, minimum })];
    }
    case 'site_follow_up':
      return sites
        .filter(
          ({ result: s }) =>
            s.status === 'compared' &&
            (s.agreement === 'higher' || s.agreement === 'lower') &&
            s.visits < check.minVisits,
        )
        .map(({ result: s }) => finding(rule, s.site, { site: s.site, visits: s.visits, minVisits: check.minVisits }));
    case 'site_threshold':
      return sites
        .filter(
          ({ result: s, lowestThreshold }) =>
            s.status === 'compared' &&
            s.measurements > 0 &&
            s.nonDetects === s.measurements &&
            lowestThreshold !== null &&
            s.inventory !== null &&
            lowestThreshold > s.inventory.value,
        )
        .map(({ result: s, lowestThreshold }) =>
          finding(rule, s.site, { site: s.site, threshold: lowestThreshold as number }),
        );
    case 'site_screening':
      return sites
        .filter(({ result: s }) => s.screening > 0 && s.visits === 0)
        .map(({ result: s }) => finding(rule, s.site, { site: s.site, count: s.screening }));
    default:
      return [];
  }
}

/** The packs whose coverage rules a reconciliation checks, in the order it checks them. */
function coveragePacks(state: ProjectState): { pack: RulePack; ref: RulePackRef }[] {
  return [
    { pack: OGMP_COVERAGE, ref: rulePackRef(OGMP_COVERAGE, BUILTIN_PACK_JSON['tracewell.ogmp']) },
    ...state.installedPacks
      .filter((i) => i.pack.rules.some((r) => isCoverageKind(r.check.kind)))
      .map((i) => ({ pack: i.pack, ref: { id: i.info.id, version: i.info.version, sha256: i.info.sha256 } })),
  ];
}

/** The coverage rules checked over the sites, given in the reconciliation's order. */
export function coverageOf(state: ProjectState, sites: readonly CoverageSite[]): ReconciliationCoverage {
  const packs = coveragePacks(state);
  const checks: CoverageCheck[] = [];
  for (const { pack } of packs) {
    for (const rule of pack.rules) {
      if (!isCoverageKind(rule.check.kind)) continue;
      const found = findingsOf(rule, sites);
      checks.push({
        packId: pack.id,
        packVersion: pack.version,
        ruleId: rule.id,
        ruleVersion: rule.version,
        severity: rule.severity,
        title: rule.title,
        titleText: own(rule.title),
        explanation: rule.explanation,
        explanationText: own(rule.explanation),
        source: rule.source,
        sourceText: own(rule.source),
        findings: found.slice(0, MAX_COVERAGE_FINDINGS),
        findingCount: found.length,
      });
    }
  }
  return { packs: packs.map((p) => p.ref), checks };
}
