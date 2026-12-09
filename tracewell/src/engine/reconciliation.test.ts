/**
 * The methane reconciliation's settings (FR-MET-04 to FR-MET-07, SAD decision D-36): decided,
 * logged, refused, reverted and replayed.
 */
import { describe, expect, it } from 'vitest';
import type { Decision, ReconciliationSettings, SaveResult } from '@tw/model';
import { awaitJob, open, withProject } from './__fixtures__/session';

const SETTINGS: ReconciliationSettings = {
  from: '2026-01-01',
  to: '2026-12-31',
  inventoryUncertainty: 30,
  iterations: 5000,
  seed: 1,
};

const set = (settings: unknown, reason = 'The 2026 reporting year'): Decision =>
  ({ kind: 'set_reconciliation', settings, reason }) as Decision;

describe('reconciliation settings', () => {
  it('are recorded as a project.reconciliation entry and shown with the methane library', async () => {
    const engine = await withProject();
    expect((await engine.getProject()).methane.reconciliation).toBeNull();
    const shuffled = { seed: 1, iterations: 5000, to: '2026-12-31', inventoryUncertainty: 30, from: '2026-01-01' };
    const [entry] = await engine.decide(set(shuffled));
    expect(entry).toMatchObject({
      action: 'project.reconciliation',
      target: {},
      old: null,
      new: SETTINGS,
      reason: 'The 2026 reporting year',
    });
    expect((await engine.getProject()).methane.reconciliation).toEqual(SETTINGS);
  });

  it('refuses settings that are not valid or not changed, without a reason, or from a Reviewer', async () => {
    const engine = await withProject();
    const message = async (d: Decision) =>
      engine.decide(d).then(
        () => 'ACCEPTED',
        (x: unknown) => {
          const e = x as { code: string; message: string; fix: string };
          return `${e.code}: ${e.message} ${e.fix}`;
        },
      );
    const fix =
      "Choose the period's first and last days, the inventory's uncertainty, the number of draws and the seed.";
    expect(await message(set(null))).toBe(
      `INVALID_INPUT: The reconciliation settings are not valid: the settings are not an object. ${fix}`,
    );
    expect(await message(set({ ...SETTINGS, to: '2025-06-30' }))).toBe(
      `INVALID_INPUT: The reconciliation settings are not valid: the period ends before it starts. ${fix}`,
    );
    expect(await message(set({ ...SETTINGS, iterations: 50 }))).toMatch(
      /the number of draws is not a whole number from 100 to 100000\./,
    );
    expect(await message(set(SETTINGS, ' '))).toMatch(/^REASON_REQUIRED: /);
    expect(await message(set(SETTINGS))).toBe('ACCEPTED');
    expect(await message(set(SETTINGS))).toBe(
      'INVALID_INPUT: The reconciliation is already set as given. Change at least one setting, or close the dialog.',
    );
    await engine.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
    expect(await message(set({ ...SETTINGS, seed: 2 }))).toBe(
      'ROLE_NOT_ALLOWED: Rhea is working as a Reviewer, who cannot set the reconciliation. Switch to an Analyst profile to set the reconciliation.',
    );
  });

  it('reverts to the settings an entry replaced, unless a later change replaced it, and survives saving', async () => {
    const engine = await withProject();
    const [first] = await engine.decide(set(SETTINGS));
    const [second] = await engine.decide(set({ ...SETTINGS, inventoryUncertainty: 50 }, 'The register states 50%'));
    await expect(engine.decide({ kind: 'revert', seq: first?.seq ?? 0, reason: 'Wrong year' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: `A later change replaced the reconciliation settings entry ${first?.seq} set.`,
      fix: 'Revert the later change first, or set the reconciliation again.',
    });
    await engine.decide({ kind: 'revert', seq: second?.seq ?? 0, reason: 'Back to 30%' });
    expect((await engine.getProject()).methane.reconciliation).toEqual(SETTINGS);
    const saved = await awaitJob<SaveResult>(engine, await engine.saveProject());
    const { engine: reopened } = await open(saved.bytes as Uint8Array);
    expect((await reopened.getProject()).methane.reconciliation).toEqual(SETTINGS);
    // Reverting the first entry now takes the settings away.
    await reopened.decide({ kind: 'revert', seq: first?.seq ?? 0, reason: 'No reconciliation this year' });
    expect((await reopened.getProject()).methane.reconciliation).toBeNull();
  });
});
