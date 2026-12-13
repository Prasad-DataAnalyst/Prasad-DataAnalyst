import { describe, expect, it } from 'vitest';
import { sha256Hex } from '@tw/io';
import { isCoverageKind, type RulePack } from '@tw/model';
import { ctxOf, viewOf } from './__fixtures__/dataset';
import {
  BUILTIN_PACK_JSON,
  CHECKS,
  GENERIC_DQ,
  OGMP_COVERAGE,
  SYSTEM_RULES,
  findRule,
  parseRulePack,
  rulePackRef,
  runRules,
} from './index';

const ALL = [GENERIC_DQ, SYSTEM_RULES];

describe('built-in packs', () => {
  it('parse and carry the planned ids and versions', () => {
    expect([GENERIC_DQ.id, GENERIC_DQ.version]).toEqual(['tracewell.generic-dq', '0.1.0']);
    expect([SYSTEM_RULES.id, SYSTEM_RULES.version]).toEqual(['tracewell.system', '0.1.0']);
    expect(GENERIC_DQ.rules).toHaveLength(22);
    expect(SYSTEM_RULES.rules).toHaveLength(13);
  });

  it('have unique, well-formed rule IDs', () => {
    const ids = ALL.flatMap((p) => p.rules.map((r) => r.id));
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^TW-(DQ|UNIT|TIME|GEO|IMP|PRJ|EXP)-\d{3}$/);
  });

  it('explain and cite every rule', () => {
    for (const r of ALL.flatMap((p) => p.rules)) {
      expect(r.explanation.length, r.id).toBeGreaterThan(40);
      expect(r.source.length, r.id).toBeGreaterThan(5);
      expect(r.message, r.id).not.toMatch(/\{(?!column|count|unit|min|max|detail)\w+\}/);
    }
  });

  it('implement every check kind they use', () => {
    for (const r of ALL.flatMap((p) => p.rules)) expect(CHECKS[r.check.kind], r.id).toBeTypeOf('function');
  });

  it('hash their exact text into the pack reference', () => {
    const text = BUILTIN_PACK_JSON['tracewell.generic-dq'];
    expect(rulePackRef(GENERIC_DQ, text)).toEqual({ id: GENERIC_DQ.id, version: '0.1.0', sha256: sha256Hex(text) });
  });

  it('are frozen', () => {
    expect(Object.isFrozen(GENERIC_DQ.rules[0])).toBe(true);
  });
});

// The placeholders each coverage check fills (SAD decision D-39).
const COVERAGE_VARS: Record<string, readonly string[]> = {
  site_sampling: ['count', 'measured', 'needed', 'minimum'],
  site_follow_up: ['site', 'visits', 'minVisits'],
  site_threshold: ['site', 'threshold'],
  site_screening: ['site', 'count'],
};

describe('the OGMP 2.0 coverage pack', () => {
  it('holds the planned coverage rules, explained and cited, with the placeholders their checks fill', () => {
    expect([OGMP_COVERAGE.id, OGMP_COVERAGE.version]).toEqual(['tracewell.ogmp', '0.1.0']);
    expect(OGMP_COVERAGE.rules.map((r) => [r.id, r.check.kind, r.severity])).toEqual([
      ['TW-OGMP-001', 'site_sampling', 'warning'],
      ['TW-OGMP-002', 'site_follow_up', 'note'],
      ['TW-OGMP-003', 'site_threshold', 'warning'],
      ['TW-OGMP-004', 'site_screening', 'note'],
    ]);
    for (const r of OGMP_COVERAGE.rules) {
      expect(isCoverageKind(r.check.kind), r.id).toBe(true);
      expect(r.explanation.length, r.id).toBeGreaterThan(40);
      expect(r.source, r.id).toMatch(/^OGMP 2\.0 /);
      const used = [...r.message.matchAll(/\{(\w+)\}/g)].map((m) => m[1] as string);
      expect(used.length, r.id).toBeGreaterThan(0);
      for (const name of used) expect(COVERAGE_VARS[r.check.kind], `${r.id} {${name}}`).toContain(name);
    }
  });

  it('starts sampling where Matrix 1 of the U&R guidance starts, for simple sites of low materiality', () => {
    expect(OGMP_COVERAGE.rules[0]?.check).toEqual({
      kind: 'site_sampling',
      minimums: [
        { sites: 9, percent: 10 },
        { sites: 100, percent: 10 },
        { sites: 1000, percent: 5 },
      ],
    });
  });

  it('takes rule IDs no other built-in pack uses, and is hashed from its exact text', () => {
    const ids = [...ALL, OGMP_COVERAGE].flatMap((p) => p.rules.map((r) => r.id));
    expect(new Set(ids).size).toBe(ids.length);
    const text = BUILTIN_PACK_JSON['tracewell.ogmp'];
    expect(rulePackRef(OGMP_COVERAGE, text)).toEqual({
      id: 'tracewell.ogmp',
      version: '0.1.0',
      sha256: sha256Hex(text),
    });
  });

  it('is not run by a check run, which skips coverage rules from any pack', async () => {
    const view = viewOf([{ name: 'Rate', type: 'number', role: 'measure' }], [[1], [null]]);
    const mixed: RulePack = {
      ...OGMP_COVERAGE,
      id: 'acme.mixed',
      rules: [...OGMP_COVERAGE.rules, { ...(GENERIC_DQ.rules[0] as RulePack['rules'][number]), id: 'ACME-001' }],
    };
    const progress: [number, number][] = [];
    const ctx = { ...ctxOf(view), onProgress: (done: number, total: number) => progress.push([done, total]) };
    expect(await runRules([OGMP_COVERAGE], ctx)).toEqual([]);
    const found = await runRules([mixed], ctx);
    expect(found.map((d) => d.ruleId)).toEqual(['ACME-001']);
    expect(progress).toEqual([[1, 1]]);
    for (const r of OGMP_COVERAGE.rules) expect(CHECKS[r.check.kind](r, OGMP_COVERAGE, [], ctx)).toEqual([]);
  });
});

describe('parseRulePack', () => {
  it('rejects a malformed pack with the path of the problem', () => {
    const bad = JSON.parse(BUILTIN_PACK_JSON['tracewell.generic-dq']) as { rules: { severity: string }[] };
    if (bad.rules[0] !== undefined) bad.rules[0].severity = 'fatal';
    expect(() => parseRulePack(bad)).toThrow(/rules\.0\.severity/);
  });

  it('rejects duplicate rule IDs', () => {
    const pack = JSON.parse(BUILTIN_PACK_JSON['tracewell.system']) as { rules: unknown[] };
    pack.rules.push(pack.rules[0]);
    expect(() => parseRulePack(pack)).toThrow();
  });
});

describe('findRule', () => {
  it('finds rules across packs', () => {
    expect(findRule(ALL, 'TW-EXP-002')?.pack.id).toBe('tracewell.system');
    expect(findRule(ALL, 'TW-NOPE-001')).toBeUndefined();
  });
});
