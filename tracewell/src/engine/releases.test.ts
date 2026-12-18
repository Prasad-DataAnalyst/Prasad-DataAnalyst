/**
 * Built-in rule packs released side by side (SAD decision D-47): a project records the releases it
 * was made with, replays its check runs with them, and moves to later ones only by a logged
 * decision; a project made before D-47 runs the first releases.
 */
import { describe, expect, it } from 'vitest';
import { AuditLog } from '@tw/audit';
import type { CheckSummary, JsonValue, RulePackRef, SaveResult } from '@tw/model';
import { readTwp, writeTwp } from '@tw/project';
import { FIRST_RELEASES, LATEST_RELEASES, type BuiltinRelease } from '@tw/rules';
import { awaitJob, checked, open, savedProject, withProject } from './__fixtures__/session';

const refs = (rs: readonly BuiltinRelease[]): RulePackRef[] => rs.map((r) => ({ ...r.ref }));
const FIRST = refs(FIRST_RELEASES);
const LATEST = refs(LATEST_RELEASES);

/**
 * The project rebuilt with each entry's payload as `payloadOf` gives it, the chain linked again, and
 * the given releases stored: a project file another version of Tracewell could have written.
 */
function relogged(
  bytes: Uint8Array,
  payloadOf: (action: string, payload: Record<string, JsonValue>) => Record<string, JsonValue>,
  packs: readonly BuiltinRelease[],
): Uint8Array {
  const twp = readTwp(bytes);
  if (twp.manifest === null || twp.auditJsonl === null || twp.unitRegistry === null) throw new Error('unreadable');
  const { entries: _entries, format: _format, formatVersion: _version, ...manifest } = twp.manifest;
  const { log } = AuditLog.fromJsonl(manifest.projectId, twp.auditJsonl);
  const rebuilt = new AuditLog(manifest.projectId);
  for (const e of log.entries()) {
    const { seq: _seq, at, actor, prev: _prev, hash: _hash, payload, ...draft } = e;
    const p = payloadOf(e.action, { ...((payload ?? {}) as Record<string, JsonValue>) });
    rebuilt.append({ ...draft, payload: p }, at, actor);
  }
  return writeTwp({
    manifest: { ...manifest, auditHead: rebuilt.head },
    originals: [...twp.originals.values()],
    auditJsonl: rebuilt.toJsonl(),
    rulePacks: packs.map((r) => ({ ref: { ...r.ref }, json: r.text })),
    unitRegistry: twp.unitRegistry,
  });
}

/** The same project as a version of Tracewell before D-47 saved it: its creation names no releases. */
function beforeD47(bytes: Uint8Array): Uint8Array {
  return relogged(
    bytes,
    (action, p) => {
      if (action === 'project.create') {
        const { rulePacks: _rulePacks, ...rest } = p;
        return rest;
      }
      return action === 'check.run' ? { ...p, packs: FIRST as unknown as JsonValue } : p;
    },
    FIRST_RELEASES,
  );
}

describe('the releases of the built-in rule packs a project runs', () => {
  it('are the latest when the project is made, recorded at its creation, with none newer', async () => {
    const engine = await withProject();
    const project = await engine.getProject();
    expect(project.builtinPacks).toEqual(LATEST);
    expect(project.newerBuiltinPacks).toEqual([]);
    const [create] = (await engine.listAudit({ action: ['project.create'] })).items;
    expect(create?.payload).toMatchObject({ rulePacks: LATEST });
    await checked(engine, 'csv_null_markers.csv');
    const [run] = (await engine.listAudit({ action: ['check.run'] })).items;
    expect(run?.payload).toMatchObject({ packs: LATEST });
    expect((await engine.listRulePacks()).map((p) => `${p.id} ${p.version}`)).toEqual([
      'tracewell.generic-dq 0.2.0',
      'tracewell.system 0.2.0',
    ]);
    await expect(engine.decide({ kind: 'update_rule_packs', reason: 'Newest rules' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message:
        'The project already runs the latest releases of the built-in rule packs: tracewell.generic-dq 0.2.0, tracewell.system 0.2.0.',
      fix: 'Run the checks as they are; there is no later release to move to.',
    });
  });

  it('are the first for a project saved before D-47, until a logged update moves it to the latest', async () => {
    const { bytes, datasetId } = await savedProject();
    const { engine, report } = await open(beforeD47(bytes));
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.readOnly).toBe(false);
    let project = await engine.getProject();
    expect(project.builtinPacks).toEqual(FIRST);
    expect(project.newerBuiltinPacks).toEqual(LATEST);
    expect((await engine.listRulePacks()).map((p) => `${p.id} ${p.version}`)).toEqual([
      'tracewell.generic-dq 0.1.0',
      'tracewell.system 0.1.0',
    ]);

    await expect(engine.decide({ kind: 'update_rule_packs', reason: ' ' })).rejects.toMatchObject({
      code: 'REASON_REQUIRED',
    });
    const [entry] = await engine.decide({ kind: 'update_rule_packs', reason: 'Adopt the clock-change rule' });
    expect(entry).toMatchObject({
      action: 'rulepack.update',
      target: {},
      old: FIRST,
      new: LATEST,
      reason: 'Adopt the clock-change rule',
    });
    project = await engine.getProject();
    expect(project.builtinPacks).toEqual(LATEST);
    expect(project.newerBuiltinPacks).toEqual([]);
    // Nothing is checked again by the update; the next check run runs the new releases.
    const summary = await awaitJob<CheckSummary>(engine, await engine.runChecks(datasetId));
    expect(summary.packs).toEqual(LATEST);
    await expect(
      engine.decide({ kind: 'revert', seq: entry?.seq ?? 0, reason: 'Back to the first releases' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', message: 'A rulepack.update entry cannot be reverted.' });

    // The file keeps every release a check run ran, and replays each run with its own.
    const saved = await awaitJob<SaveResult>(engine, await engine.saveProject());
    const stored = readTwp(saved.bytes as Uint8Array);
    expect(stored.rulePacks.map((p) => `${p.ref.id} ${p.ref.version}`)).toEqual([
      'tracewell.generic-dq 0.1.0',
      'tracewell.system 0.1.0',
      'tracewell.generic-dq 0.2.0',
      'tracewell.system 0.2.0',
    ]);
    expect(stored.rulePacks.map((p) => p.json)).toEqual([
      FIRST_RELEASES[0]?.text,
      FIRST_RELEASES[1]?.text,
      LATEST_RELEASES[0]?.text,
      LATEST_RELEASES[1]?.text,
    ]);
    const again = await open(saved.bytes as Uint8Array);
    expect(again.report.checks.filter((c) => !c.ok)).toEqual([]);
    expect((await again.engine.getProject()).builtinPacks).toEqual(LATEST);
  });

  it('cannot include a release this version of Tracewell does not carry: the project opens read-only', async () => {
    const { bytes } = await savedProject();
    const unknown = { id: 'tracewell.generic-dq', version: '0.9.0', sha256: 'a'.repeat(64) };
    const later = relogged(
      bytes,
      (action, p) =>
        action === 'project.create' ? { ...p, rulePacks: [unknown, LATEST[1]] as unknown as JsonValue } : p,
      LATEST_RELEASES,
    );
    const { report } = await open(later);
    expect(report.readOnly).toBe(true);
    expect(report.checks.filter((c) => !c.ok)).toEqual([
      expect.objectContaining({
        id: 'replay-digest',
        ruleId: 'TW-PRJ-003',
        detail:
          'Rebuilding the project stopped at audit entry 1: Entry 1 runs release 0.9.0 of the rule pack tracewell.generic-dq, which this version of Tracewell does not carry.',
      }),
    ]);
  });
});
