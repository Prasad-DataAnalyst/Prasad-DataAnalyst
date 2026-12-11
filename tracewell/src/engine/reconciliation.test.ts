/**
 * The methane reconciliation's settings (FR-MET-04 to FR-MET-07, SAD decision D-36) and the
 * investigations of its gaps (FR-MET-09, decision D-37): decided, logged, refused, reverted and
 * replayed.
 */
import { describe, expect, it } from 'vitest';
import type { Decision, Investigation, ReconciliationSettings, SaveResult } from '@tw/model';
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

const FOUND: Investigation = {
  site: 'North',
  cause: 'missing-source',
  explanation: 'A compressor vent the register lacks; the 2026-06-10 survey found it.',
  adjustment: 2.5,
  uncertainty: 40,
};

const investigate = (site: unknown, investigation: unknown, reason = 'Field visit of 2026-07-03'): Decision =>
  ({ kind: 'set_investigation', site, investigation, reason }) as Decision;

describe('investigations', () => {
  it('are recorded as project.investigation entries, one per site, and listed in site order', async () => {
    const engine = await withProject();
    expect((await engine.getProject()).methane.investigations).toEqual([]);
    const shuffled = {
      uncertainty: 40,
      adjustment: 2.5,
      explanation: ` ${FOUND.explanation}\n`,
      cause: 'missing-source',
      site: ' North',
    };
    const [entry] = await engine.decide(investigate('North ', shuffled));
    expect(entry).toMatchObject({ action: 'project.investigation', target: {}, old: null, new: FOUND });
    const east: Investigation = { ...FOUND, site: 'East', cause: 'attribution', adjustment: 0, uncertainty: null };
    await engine.decide(investigate('East', east));
    expect((await engine.getProject()).methane.investigations).toEqual([east, FOUND]);
    const [changed] = await engine.decide(investigate('North', { ...FOUND, adjustment: 3 }, 'Measured again'));
    expect(changed).toMatchObject({ old: FOUND, new: { ...FOUND, adjustment: 3 } });
    const [removed] = await engine.decide(investigate('East', null, 'Recorded in error'));
    expect(removed).toMatchObject({ old: east, new: null });
    expect((await engine.getProject()).methane.investigations).toEqual([{ ...FOUND, adjustment: 3 }]);
  });

  it('refuses investigations that are not valid, not changed or not there, without a reason, or from a Reviewer', async () => {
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
      "Name the site, choose a cause, say what was found, and give the adjustment to the site's inventory in kg/h, 0 for none, with its uncertainty or none.";
    expect(await message(investigate(' ', FOUND))).toBe(
      'INVALID_INPUT: A site is named by text of 1 to 200 characters. Name the site as the datasets do.',
    );
    expect(await message(investigate(7, FOUND))).toMatch(/^INVALID_INPUT: A site is named by text/);
    expect(await message(investigate('North', null))).toBe(
      'NOT_FOUND: No investigation of site North is recorded. Choose a site whose investigation is recorded.',
    );
    expect(await message(investigate('North', { ...FOUND, cause: 'leak' }))).toBe(
      `INVALID_INPUT: The investigation is not valid: the cause is not one of missing-source, inventory-rate, intermittent, measurement, attribution and other. ${fix}`,
    );
    expect(await message(investigate('North', { ...FOUND, adjustment: 0 }))).toBe(
      `INVALID_INPUT: The investigation is not valid: an adjustment of 0 has no uncertainty. ${fix}`,
    );
    expect(await message(investigate('South', FOUND))).toBe(
      'INVALID_INPUT: The investigation is of site North, not South, the site it is recorded for. Record an investigation under its own site.',
    );
    expect(await message(investigate('North', FOUND, ' '))).toMatch(/^REASON_REQUIRED: /);
    expect(await message(investigate('North', FOUND))).toBe('ACCEPTED');
    expect(await message(investigate('North', { ...FOUND, explanation: ` ${FOUND.explanation} ` }))).toBe(
      'INVALID_INPUT: The investigation of site North is already recorded as given. Change at least one value, or close the dialog.',
    );
    await engine.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
    expect(await message(investigate('North', null))).toBe(
      'ROLE_NOT_ALLOWED: Rhea is working as a Reviewer, who cannot record investigations. Switch to an Analyst profile to record investigations.',
    );
  });

  it('reverts to what an entry replaced, unless a later change of the site replaced it, and survives saving', async () => {
    const engine = await withProject();
    const [first] = await engine.decide(investigate('North', FOUND));
    const [second] = await engine.decide(
      investigate('North', { ...FOUND, uncertainty: null }, 'No uncertainty stated'),
    );
    await engine.decide(investigate('East', { ...FOUND, site: 'East' }));
    await expect(engine.decide({ kind: 'revert', seq: first?.seq ?? 0, reason: 'Wrong site' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: `A later change replaced the investigation of site North as entry ${first?.seq} left it.`,
      fix: 'Revert the later change first, or record the investigation again.',
    });
    await engine.decide({ kind: 'revert', seq: second?.seq ?? 0, reason: 'The 40% stands' });
    expect((await engine.getProject()).methane.investigations).toEqual([{ ...FOUND, site: 'East' }, FOUND]);
    const saved = await awaitJob<SaveResult>(engine, await engine.saveProject());
    const { engine: reopened } = await open(saved.bytes as Uint8Array);
    expect((await reopened.getProject()).methane.investigations).toEqual([{ ...FOUND, site: 'East' }, FOUND]);
    // Reverting the first entry now takes North's investigation away, and reverting that records it again.
    const [undone] = await reopened.decide({ kind: 'revert', seq: first?.seq ?? 0, reason: 'Not North after all' });
    expect((await reopened.getProject()).methane.investigations).toEqual([{ ...FOUND, site: 'East' }]);
    expect(undone?.action).toBe('entry.revert');
  });
});
