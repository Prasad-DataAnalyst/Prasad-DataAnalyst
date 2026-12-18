import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '@tw/io';
import { isCoverageKind, type RulePack } from '@tw/model';
import { ctxOf, viewOf } from './__fixtures__/dataset';
import {
  BUILTIN_PACK_JSON,
  BUILTIN_RELEASES,
  CHECKS,
  FIRST_RELEASES,
  GENERIC_DQ,
  LATEST_RELEASES,
  OGMP_COVERAGE,
  SYSTEM_RULES,
  builtinRelease,
  findRule,
  parseRulePack,
  rulePackRef,
  runRules,
} from './index';

const ALL = [GENERIC_DQ, SYSTEM_RULES];
const PACKS_DIR = new URL('./packs/', import.meta.url);

describe('built-in packs', () => {
  it('parse and carry the planned ids and versions', () => {
    expect([GENERIC_DQ.id, GENERIC_DQ.version]).toEqual(['tracewell.generic-dq', '0.3.0']);
    expect([SYSTEM_RULES.id, SYSTEM_RULES.version]).toEqual(['tracewell.system', '0.2.0']);
    expect(GENERIC_DQ.rules).toHaveLength(25);
    expect(SYSTEM_RULES.rules).toHaveLength(13);
  });

  it('are released side by side, a project made before D-47 running the first releases', () => {
    const refs = (rs: typeof BUILTIN_RELEASES): string[] => rs.map((r) => `${r.ref.id} ${r.ref.version}`);
    expect(refs(BUILTIN_RELEASES)).toEqual([
      'tracewell.generic-dq 0.1.0',
      'tracewell.generic-dq 0.2.0',
      'tracewell.generic-dq 0.3.0',
      'tracewell.system 0.1.0',
      'tracewell.system 0.2.0',
    ]);
    expect(refs(FIRST_RELEASES)).toEqual(['tracewell.generic-dq 0.1.0', 'tracewell.system 0.1.0']);
    expect(refs(LATEST_RELEASES)).toEqual(['tracewell.generic-dq 0.3.0', 'tracewell.system 0.2.0']);
    expect(LATEST_RELEASES.map((r) => r.pack)).toEqual([GENERIC_DQ, SYSTEM_RULES]);
    // A later release keeps every rule of the one before unchanged, and adds the clock-change rule.
    const [first, second, third] = BUILTIN_RELEASES.slice(0, 3).map((r) => r.pack.rules);
    const added = second?.findIndex((r) => r.id === 'TW-TIME-008') ?? -1;
    expect(second?.[added - 1]?.id).toBe('TW-TIME-007');
    expect(second?.filter((_, i) => i !== added)).toEqual(first);
    expect(second?.[added]?.check).toEqual({ kind: 'clock_change' });
    // The third adds the source-quality rules after TW-DQ-007 (D-49), the rest unchanged.
    const bad = third?.findIndex((r) => r.id === 'TW-DQ-008') ?? -1;
    expect(third?.[bad - 1]?.id).toBe('TW-DQ-007');
    expect(third?.slice(bad, bad + 2).map((r) => [r.id, r.severity, r.check, r.appliesTo])).toEqual([
      ['TW-DQ-008', 'error', { kind: 'source_quality', level: 'bad' }, { roles: ['quality'] }],
      ['TW-DQ-009', 'warning', { kind: 'source_quality', level: 'uncertain' }, { roles: ['quality'] }],
    ]);
    expect(third?.filter((_, i) => i !== bad && i !== bad + 1)).toEqual(second);
    // The system pack's second release changes only TW-IMP-002's words: the table a sheet's import
    // takes need not be its first (D-48).
    const [system1, system2] = BUILTIN_RELEASES.filter((r) => r.pack.id === 'tracewell.system').map(
      (r) => r.pack.rules,
    );
    const changed = (system2 ?? []).flatMap((r, i) =>
      JSON.stringify(r) === JSON.stringify(system1?.[i]) ? [] : [r.id],
    );
    expect(changed).toEqual(['TW-IMP-002']);
    expect(findRule([SYSTEM_RULES], 'TW-IMP-002')?.rule).toMatchObject({
      version: '0.2.0',
      message: 'The sheet holds more than one table; one of them was imported ({detail}).',
    });
  });

  it('carry each release file of the packs folder, by its exact text, and find a release by its whole reference', () => {
    const files = readdirSync(PACKS_DIR)
      .filter((f) => f.endsWith('.json') && !f.startsWith('ogmp-'))
      .sort();
    expect(files).toEqual([
      'generic-dq-0.1.0.json',
      'generic-dq-0.2.0.json',
      'generic-dq-0.3.0.json',
      'system-0.1.0.json',
      'system-0.2.0.json',
    ]);
    files.forEach((f, i) => {
      const text = readFileSync(new URL(f, PACKS_DIR), 'utf8');
      const r = BUILTIN_RELEASES[i];
      if (r === undefined) throw new Error(`no release for ${f}`);
      expect(r.text, f).toBe(text);
      expect(r.ref, f).toEqual({ id: r.pack.id, version: r.pack.version, sha256: sha256Hex(text) });
      expect(f).toBe(`${r.pack.id.replace('tracewell.', '')}-${r.pack.version}.json`);
      expect(builtinRelease({ ...r.ref })).toBe(r);
    });
    const first = BUILTIN_RELEASES[0]?.ref;
    expect(builtinRelease({ id: 'tracewell.generic-dq', version: '0.1.0', sha256: first?.sha256 ?? '' })).toBe(
      BUILTIN_RELEASES[0],
    );
    expect(builtinRelease({ id: 'tracewell.generic-dq', version: '0.1.0', sha256: '0'.repeat(64) })).toBeUndefined();
    expect(
      builtinRelease({ id: 'tracewell.generic-dq', version: '0.9.0', sha256: first?.sha256 ?? '' }),
    ).toBeUndefined();
  });

  it('have unique, well-formed rule IDs', () => {
    const ids = ALL.flatMap((p) => p.rules.map((r) => r.id));
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^TW-(DQ|UNIT|TIME|GEO|IMP|PRJ|EXP)-\d{3}$/);
  });

  it('explain and cite every rule of every release', () => {
    for (const r of BUILTIN_RELEASES.flatMap((p) => p.pack.rules)) {
      expect(r.explanation.length, r.id).toBeGreaterThan(40);
      expect(r.source.length, r.id).toBeGreaterThan(5);
      expect(r.message, r.id).not.toMatch(/\{(?!column|count|unit|min|max|detail|from|to)\w+\}/);
    }
  });

  it('implement every check kind they use', () => {
    for (const r of ALL.flatMap((p) => p.rules)) expect(CHECKS[r.check.kind], r.id).toBeTypeOf('function');
  });

  it('hash their exact text into the pack reference', () => {
    const text = BUILTIN_PACK_JSON['tracewell.generic-dq'];
    expect(rulePackRef(GENERIC_DQ, text)).toEqual({ id: GENERIC_DQ.id, version: '0.3.0', sha256: sha256Hex(text) });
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
