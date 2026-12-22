/**
 * The coverage rules a reconciliation checks over its sites (FR-MET-11, SAD decision D-39): the
 * built-in OGMP pack's, then those of each installed pack in install order, each finding where the
 * sites as reconciled fall short of what it expects. The native engine (coverage.rs) finds the
 * same; the conformance tests hold it to that.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_COVERAGE_FINDINGS,
  type CoverageCheck,
  type Estimate,
  type InstalledRulePack,
  type ReconciliationCoverage,
  type ReconciliationSite,
  type RuleDef,
  type RulePack,
} from '@tw/model';
import { BUILTIN_PACK_JSON, OGMP_COVERAGE, rulePackRef } from '@tw/rules';
import { coverageOf, type CoverageSite } from './coverage';
import { emptyProject, type ProjectState } from './state';

const e = (value: number, low = value, high = value): Estimate => ({ value, low, high });

function site(
  name: string,
  over: Partial<ReconciliationSite> = {},
  lowestThreshold: number | null = null,
): CoverageSite {
  return {
    result: {
      site: name,
      status: 'compared',
      inventory: e(1, 0.7, 1.3),
      measured: e(1, 0.8, 1.2),
      gap: e(0, -0.5, 0.5),
      ratio: e(1, 0.6, 1.6),
      agreement: 'agree',
      sources: 1,
      visits: 1,
      measurements: 1,
      nonDetects: 0,
      operatingHours: null,
      unknownHours: null,
      operatingFraction: 1,
      sensitivity: null,
      screening: 0,
      adjusted: null,
      ...over,
    },
    lowestThreshold,
  };
}

const notMeasured = (name: string) =>
  site(name, {
    status: 'not-measured',
    measured: null,
    gap: null,
    ratio: null,
    agreement: null,
    visits: 0,
    measurements: 0,
  });

/** `measured` compared sites and `count - measured` sites not measured. */
function population(count: number, measured: number): CoverageSite[] {
  return Array.from({ length: count }, (_, i) => (i < measured ? site(`S${i}`) : notMeasured(`S${i}`)));
}

const check = (c: ReconciliationCoverage, ruleId: string) => c.checks.find((x) => x.ruleId === ruleId) as CoverageCheck;
const messages = (c: ReconciliationCoverage, ruleId: string) => check(c, ruleId).findings.map((f) => f.message);
const project = (): ProjectState => emptyProject('p1');

describe('the coverage of a reconciliation (decision D-39)', () => {
  it("checks the OGMP pack's four rules, in its order, and names the pack it took them from", () => {
    const c = coverageOf(project(), [site('North')]);
    expect(c.packs).toEqual([rulePackRef(OGMP_COVERAGE, BUILTIN_PACK_JSON['tracewell.ogmp'])]);
    expect(c.checks.map((x) => [x.packId, x.packVersion, x.ruleId, x.ruleVersion, x.severity])).toEqual([
      ['tracewell.ogmp', '0.1.0', 'TW-OGMP-001', '0.1.0', 'warning'],
      ['tracewell.ogmp', '0.1.0', 'TW-OGMP-002', '0.1.0', 'note'],
      ['tracewell.ogmp', '0.1.0', 'TW-OGMP-003', '0.1.0', 'warning'],
      ['tracewell.ogmp', '0.1.0', 'TW-OGMP-004', '0.1.0', 'note'],
    ]);
    const rule = OGMP_COVERAGE.rules[0] as RuleDef;
    expect(check(c, 'TW-OGMP-001')).toMatchObject({
      title: rule.title,
      titleText: { template: rule.title, values: [] },
      explanation: rule.explanation,
      explanationText: { template: rule.explanation, values: [] },
      source: rule.source,
      sourceText: { template: rule.source, values: [] },
      findings: [],
      findingCount: 0,
    });
  });

  it('asks for the share of the sites in the inventory that Matrix 1 asks for at their number, and none past 1,000', () => {
    const sampling = (count: number, measured: number) =>
      messages(coverageOf(project(), population(count, measured)), 'TW-OGMP-001');
    const short = (measured: number, count: number, needed: number, minimum: number) => [
      `Sites measured at site level in the period: ${measured} of the ${count} in the inventory, fewer than the ${needed} that ${minimum}% of them makes.`,
    ];
    expect(sampling(9, 0)).toEqual(short(0, 9, 1, 10));
    expect(sampling(9, 1)).toEqual([]);
    expect(sampling(10, 0)).toEqual(short(0, 10, 1, 10));
    expect(sampling(10, 1)).toEqual([]);
    expect(sampling(100, 9)).toEqual(short(9, 100, 10, 10));
    expect(sampling(100, 10)).toEqual([]);
    expect(sampling(101, 5)).toEqual(short(5, 101, 6, 5));
    expect(sampling(101, 6)).toEqual([]);
    expect(sampling(1000, 49)).toEqual(short(49, 1000, 50, 5));
    expect(sampling(1000, 50)).toEqual([]);
    expect(sampling(1001, 0)).toEqual([]);
    expect(sampling(0, 0)).toEqual([]);
  });

  it('counts only the sites in the inventory, and finds about them together', () => {
    const c = coverageOf(project(), [
      notMeasured('A'),
      notMeasured('B'),
      site('Pad 9', { status: 'not-in-inventory', inventory: null, gap: null, ratio: null, agreement: null }),
      site('Pad 12', {
        status: 'screening-only',
        inventory: null,
        measured: null,
        gap: null,
        ratio: null,
        agreement: null,
        visits: 0,
        measurements: 0,
        screening: 2,
      }),
    ]);
    const found = check(c, 'TW-OGMP-001');
    expect(found.findings).toEqual([
      {
        site: null,
        message:
          'Sites measured at site level in the period: 0 of the 2 in the inventory, fewer than the 1 that 10% of them makes.',
        messageText: {
          template:
            'Sites measured at site level in the period: {0} of the {1} in the inventory, fewer than the {2} that {3}% of them makes.',
          values: ['0', '2', '1', '10'],
        },
      },
    ]);
    expect(found.findingCount).toBe(1);
  });

  it('follows up a site whose gap is significant and that was measured on a single visit', () => {
    const c = coverageOf(project(), [
      site('Higher once', { agreement: 'higher', gap: e(2, 1, 3) }),
      site('Lower once', { agreement: 'lower', gap: e(-2, -3, -1) }),
      site('Higher twice', { agreement: 'higher', gap: e(2, 1, 3), visits: 2, measurements: 2 }),
      site('Agrees once'),
      notMeasured('Not measured'),
    ]);
    expect(check(c, 'TW-OGMP-002').findings).toEqual([
      {
        site: 'Higher once',
        message:
          "Higher once: the gap's 95% range does not include zero, and the site was measured on fewer than 2 visits in the period.",
        messageText: {
          template:
            "{0}: the gap's 95% range does not include zero, and the site was measured on fewer than {1} visits in the period.",
          values: ['Higher once', '2'],
        },
      },
      {
        site: 'Lower once',
        message:
          "Lower once: the gap's 95% range does not include zero, and the site was measured on fewer than 2 visits in the period.",
        messageText: {
          template:
            "{0}: the gap's 95% range does not include zero, and the site was measured on fewer than {1} visits in the period.",
          values: ['Lower once', '2'],
        },
      },
    ]);
  });

  it('finds a site whose every measurement is a non-detect at thresholds above its inventory', () => {
    const silent = { measurements: 3, nonDetects: 3, inventory: e(1.5, 1, 2) };
    const c = coverageOf(project(), [
      site('Above', silent, 2.5),
      site('At', silent, 1.5),
      site('One detected', { ...silent, nonDetects: 2 }, 2.5),
      site('Not measured', { ...silent, status: 'not-measured', measured: null, visits: 0 }, null),
    ]);
    expect(messages(c, 'TW-OGMP-003')).toEqual([
      "Above: every site-level measurement in the period is a non-detect, and the lowest detection threshold among them, 2.5 kg/h, is above the site's inventory.",
    ]);
    expect(check(c, 'TW-OGMP-003').findings[0]?.messageText.values).toEqual(['Above', '2.5']);
  });

  it('finds a site detected by screening and never measured at site level', () => {
    const c = coverageOf(project(), [
      site('Pad 12', {
        status: 'screening-only',
        inventory: null,
        measured: null,
        gap: null,
        ratio: null,
        agreement: null,
        visits: 0,
        measurements: 0,
        screening: 3,
      }),
      notMeasured('Screened, not measured'),
      site('Screened and measured', { screening: 1 }),
    ]);
    expect(messages(c, 'TW-OGMP-004')).toEqual([
      'Pad 12 has detections by screening in the period, but no site-level measurement.',
    ]);
  });

  it('lists at most 1,000 findings of a check, and counts them all', () => {
    const many = Array.from({ length: MAX_COVERAGE_FINDINGS + 1 }, (_, i) =>
      site(`Pad ${i}`, { status: 'screening-only', inventory: null, measured: null, visits: 0, screening: 1 }),
    );
    const found = check(coverageOf(project(), many), 'TW-OGMP-004');
    expect(found.findings).toHaveLength(MAX_COVERAGE_FINDINGS);
    expect(found.findingCount).toBe(MAX_COVERAGE_FINDINGS + 1);
    expect(found.findings.at(-1)?.site).toBe(`Pad ${MAX_COVERAGE_FINDINGS - 1}`);
  });

  it("checks an installed pack's coverage rules after the OGMP pack's, and leaves out a pack with none", () => {
    const rule = (id: string, check: RuleDef['check'], message: string): RuleDef => ({
      id,
      version: '1.0.0',
      title: `Coverage ${id}`,
      category: 'completeness',
      severity: 'error',
      appliesTo: { dataset: true },
      check,
      message,
      explanation: 'What the operator standard MR-7 asks for.',
      source: 'MR-7, section 2',
    });
    const pack = (id: string, rules: RuleDef[]): RulePack => ({
      id,
      version: '2.0.0',
      title: id,
      source: 'ACME',
      rules,
    });
    const info = (p: RulePack): InstalledRulePack => ({
      id: p.id,
      version: p.version,
      title: p.title,
      sha256: `${p.id}-sha`,
      publisher: 'ACME Ltd',
      keyId: 'k1',
      rules: p.rules.length,
    });
    const strict = pack('acme.coverage', [
      rule('ACME-C1', { kind: 'not_null' }, 'Not a coverage rule.'),
      rule(
        'ACME-C2',
        { kind: 'site_sampling', minimums: [{ sites: 1000, percent: 50 }] },
        '{measured} of {count}, under {needed} ({minimum}%).',
      ),
      rule('ACME-C3', { kind: 'site_follow_up', minVisits: 3 }, '{site}: {visits} of {minVisits} visits.'),
    ]);
    const plain = pack('acme.plain', [rule('ACME-P1', { kind: 'not_null' }, 'Not a coverage rule.')]);
    const state = project();
    state.installedPacks = [strict, plain].map((p) => ({ info: info(p), pack: p }));
    const c = coverageOf(state, [site('A', { agreement: 'higher', visits: 2 }), notMeasured('B'), notMeasured('C')]);
    expect(c.packs.map((p) => [p.id, p.version, p.sha256])).toEqual([
      ['tracewell.ogmp', '0.1.0', rulePackRef(OGMP_COVERAGE, BUILTIN_PACK_JSON['tracewell.ogmp']).sha256],
      ['acme.coverage', '2.0.0', 'acme.coverage-sha'],
    ]);
    expect(c.checks.map((x) => x.ruleId)).toEqual([
      'TW-OGMP-001',
      'TW-OGMP-002',
      'TW-OGMP-003',
      'TW-OGMP-004',
      'ACME-C2',
      'ACME-C3',
    ]);
    expect(messages(c, 'ACME-C2')).toEqual(['1 of 3, under 2 (50%).']);
    expect(messages(c, 'ACME-C3')).toEqual(['A: 2 of 3 visits.']);
    // The OGMP pack finds nothing here: one in three measured, and A visited twice.
    expect(messages(c, 'TW-OGMP-001')).toEqual([]);
    expect(messages(c, 'TW-OGMP-002')).toEqual([]);
    expect(check(c, 'ACME-C3')).toMatchObject({ packId: 'acme.coverage', packVersion: '2.0.0', severity: 'error' });
  });
});
