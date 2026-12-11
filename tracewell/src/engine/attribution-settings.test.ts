/**
 * The attribution's settings (FR-MET-03, SAD decision D-38): decided, logged, refused, reverted
 * and replayed.
 */
import { describe, expect, it } from 'vitest';
import type { AttributionSettings, Decision, SaveResult } from '@tw/model';
import { awaitJob, open, withProject } from './__fixtures__/session';

const SETTINGS: AttributionSettings = { radius: 200, near: 50, windTolerance: 45 };

const set = (settings: unknown, reason = 'The aerial survey of 2026'): Decision =>
  ({ kind: 'set_attribution', settings, reason }) as Decision;

describe('attribution settings', () => {
  it('are recorded as a project.attribution entry and shown with the methane library', async () => {
    const engine = await withProject();
    expect((await engine.getProject()).methane.attribution).toBeNull();
    const [entry] = await engine.decide(set({ windTolerance: 45, near: 50, radius: 200 }));
    expect(entry).toMatchObject({
      action: 'project.attribution',
      target: {},
      old: null,
      new: SETTINGS,
      reason: 'The aerial survey of 2026',
    });
    expect((await engine.getProject()).methane.attribution).toEqual(SETTINGS);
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
    const fix = 'Give the radius and the near distance in metres, and the wind tolerance in degrees.';
    expect(await message(set(null))).toBe(
      `INVALID_INPUT: The attribution settings are not valid: the settings are not an object. ${fix}`,
    );
    expect(await message(set({ ...SETTINGS, near: 250 }))).toBe(
      `INVALID_INPUT: The attribution settings are not valid: the near distance is greater than the radius. ${fix}`,
    );
    expect(await message(set({ ...SETTINGS, windTolerance: '45' }))).toMatch(
      /the wind tolerance is not an angle in degrees greater than 0 and at most 90\./,
    );
    expect(await message(set(SETTINGS, ' '))).toMatch(/^REASON_REQUIRED: /);
    expect(await message(set(SETTINGS))).toBe('ACCEPTED');
    expect(await message(set(SETTINGS))).toBe(
      'INVALID_INPUT: The attribution is already set as given. Change at least one setting, or close the dialog.',
    );
    await engine.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
    expect(await message(set({ ...SETTINGS, radius: 500 }))).toBe(
      'ROLE_NOT_ALLOWED: Rhea is working as a Reviewer, who cannot set the attribution. Switch to an Analyst profile to set the attribution.',
    );
  });

  it('reverts to the settings an entry replaced, unless a later change replaced it, and survives saving', async () => {
    const engine = await withProject();
    const [first] = await engine.decide(set(SETTINGS));
    const [second] = await engine.decide(set({ ...SETTINGS, radius: 1500 }, 'Satellite plumes'));
    await expect(engine.decide({ kind: 'revert', seq: first?.seq ?? 0, reason: 'Wrong radius' })).rejects.toMatchObject(
      {
        code: 'INVALID_INPUT',
        message: `A later change replaced the attribution settings entry ${first?.seq} set.`,
        fix: 'Revert the later change first, or set the attribution again.',
      },
    );
    await engine.decide({ kind: 'revert', seq: second?.seq ?? 0, reason: 'Back to the aerial survey' });
    expect((await engine.getProject()).methane.attribution).toEqual(SETTINGS);
    const saved = await awaitJob<SaveResult>(engine, await engine.saveProject());
    const { engine: reopened } = await open(saved.bytes as Uint8Array);
    expect((await reopened.getProject()).methane.attribution).toEqual(SETTINGS);
    // Reverting the first entry now takes the settings away.
    await reopened.decide({ kind: 'revert', seq: first?.seq ?? 0, reason: 'No attribution this year' });
    expect((await reopened.getProject()).methane.attribution).toBeNull();
  });
});
