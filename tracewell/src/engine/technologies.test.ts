/** The methane technology library (FR-MET-01, FR-MET-13): edited by decisions, logged, reverted and replayed. */
import { describe, expect, it } from 'vitest';
import { TECHNOLOGY_LIBRARY } from '@tw/methane';
import type { Decision, MethaneTechnology, SaveResult } from '@tw/model';
import { awaitJob, open, withProject } from './__fixtures__/session';

const LIDAR = TECHNOLOGY_LIBRARY.technologies[1] as MethaneTechnology;
const DRONE: MethaneTechnology = {
  id: 'drone-tdlas',
  name: '  Drone, laser absorption  ',
  platform: 'drone',
  temporalCoverage: 'snapshot',
  scale: 'source',
  detectionThreshold: { low: 0.1, high: 0.5 },
  quantificationUncertainty: 40,
  siteLevel: true,
  references: ['  Provider test report TR-12 (2026), controlled releases  '],
  note: '',
};

const set = (id: string, technology: unknown, reason = 'Per the provider test report'): Decision =>
  ({ kind: 'set_technology', id, technology, reason }) as Decision;

const ids = (list: { id: string }[]) => list.map((t) => t.id);

describe('the methane technology library', () => {
  it('starts as the built-in library, whose version and digest it states', async () => {
    const engine = await withProject();
    const { methane } = await engine.getProject();
    expect(methane.library.version).toBe('2026.1');
    expect(methane.library.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(methane.technologies).toEqual(methane.library.technologies);
    expect(ids(methane.technologies)).toEqual([
      'continuous-point-sensors',
      'aerial-lidar',
      'satellite-point-source',
      'satellite-multispectral',
    ]);
    // Satellites count as site-level measurement only when the project says so (FR-MET-13).
    expect(methane.technologies.map((t) => t.siteLevel)).toEqual([true, true, false, false]);
  });

  it('records an edit, an addition and a removal as project.technology entries with their reasons', async () => {
    const engine = await withProject();
    const edited = { ...LIDAR, detectionThreshold: { low: 0.6, high: 2 } };
    const [entry] = await engine.decide(set('aerial-lidar', edited));
    expect(entry).toMatchObject({ action: 'project.technology', target: {}, old: LIDAR, new: edited });
    const [added] = await engine.decide(set('drone-tdlas', DRONE, 'New survey provider'));
    // Texts are kept trimmed.
    expect(added?.new).toMatchObject({
      name: 'Drone, laser absorption',
      references: ['Provider test report TR-12 (2026), controlled releases'],
    });
    await engine.decide(set('satellite-multispectral', null, 'Not used by this operator'));
    const { methane } = await engine.getProject();
    expect(ids(methane.technologies)).toEqual([
      'continuous-point-sensors',
      'aerial-lidar',
      'satellite-point-source',
      'drone-tdlas',
    ]);
    expect(methane.technologies[1]?.detectionThreshold).toEqual({ low: 0.6, high: 2 });
    // The built-in library is unchanged.
    expect(methane.library.technologies[1]).toEqual(LIDAR);
    // A removed built-in technology goes back to its place in the library's order.
    const multispectral = TECHNOLOGY_LIBRARY.technologies[3] as MethaneTechnology;
    await engine.decide(set('satellite-multispectral', multispectral, 'Needed after all'));
    expect(ids((await engine.getProject()).methane.technologies)).toEqual([
      'continuous-point-sensors',
      'aerial-lidar',
      'satellite-point-source',
      'satellite-multispectral',
      'drone-tdlas',
    ]);
  });

  it('refuses what is not a technology, a mismatched ID, an unchanged one, an unknown removal and a missing reason', async () => {
    const engine = await withProject();
    const refused = async (d: Decision) => engine.decide(d).catch((e: unknown) => e);
    expect(await refused(set('Aerial', LIDAR))).toMatchObject({
      code: 'INVALID_INPUT',
      message:
        "A technology's ID is 1 to 40 lowercase letters, digits and hyphens that start and end with a letter or a digit.",
    });
    expect(await refused(set('aerial-lidar', { ...LIDAR, references: [] }))).toMatchObject({
      message:
        'The technology is not valid: the technology states a detection threshold or a quantification uncertainty but names no reference for it.',
    });
    expect(await refused(set('aerial-lidar', { ...LIDAR, detectionThreshold: { low: 3, high: 1 } }))).toMatchObject({
      message: "The technology is not valid: the detection threshold's low value is greater than its high value.",
    });
    expect(await refused(set('aerial-lidar', { ...LIDAR, platform: 'boat' }))).toMatchObject({
      message:
        'The technology is not valid: the platform is not one of fixed, aircraft, drone, vehicle, satellite and handheld.',
    });
    expect(await refused(set('aerial-lidar', { ...LIDAR, colour: 'red', alpha: 1 }))).toMatchObject({
      message: 'The technology is not valid: the technology has the unknown member alpha, colour.',
    });
    expect(await refused(set('drone-tdlas', LIDAR))).toMatchObject({
      message: "The technology's ID is aerial-lidar, not drone-tdlas, the technology being set.",
    });
    expect(await refused(set('aerial-lidar', LIDAR))).toMatchObject({
      message: 'The library already holds technology aerial-lidar as given.',
    });
    expect(await refused(set('drone-tdlas', null))).toMatchObject({
      code: 'NOT_FOUND',
      message: "There is no technology drone-tdlas in the project's library.",
    });
    expect(await refused(set('drone-tdlas', DRONE, ' '))).toMatchObject({ code: 'REASON_REQUIRED' });
    // The message keeps its parts for translation.
    expect(await refused(set('aerial-lidar', { ...LIDAR, name: '' }))).toMatchObject({
      messageText: {
        template: 'The technology is not valid: {0}.',
        values: [{ template: 'the technology has no name', values: [] }],
      },
    });
    expect((await engine.getProject()).auditHead.seq).toBe(1);
  });

  it('is for an Analyst: a Reviewer is refused', async () => {
    const engine = await withProject();
    await engine.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
    await expect(engine.decide(set('drone-tdlas', DRONE))).rejects.toMatchObject({ code: 'ROLE_NOT_ALLOWED' });
  });

  it('reverts to what an entry replaced, unless a later change replaced it, and survives saving and opening', async () => {
    const engine = await withProject();
    const [first] = await engine.decide(set('aerial-lidar', { ...LIDAR, quantificationUncertainty: 50 }));
    const [second] = await engine.decide(
      set('aerial-lidar', { ...LIDAR, quantificationUncertainty: 60 }, 'Later report'),
    );
    await expect(engine.decide({ kind: 'revert', seq: first?.seq ?? 0, reason: 'Wrong report' })).rejects.toMatchObject(
      {
        message: `A later change replaced technology aerial-lidar as entry ${first?.seq} set it.`,
      },
    );
    await engine.decide({ kind: 'revert', seq: second?.seq ?? 0, reason: 'Report withdrawn' });
    expect((await engine.getProject()).methane.technologies[1]?.quantificationUncertainty).toBe(50);
    const [added] = await engine.decide(set('drone-tdlas', DRONE, 'New provider'));
    await engine.decide({ kind: 'revert', seq: added?.seq ?? 0, reason: 'Contract not signed' });
    await engine.decide(set('drone-tdlas', DRONE, 'Contract signed'));
    const before = (await engine.getProject()).methane;
    const saved = await awaitJob<SaveResult>(engine, await engine.saveProject());
    const { engine: reopened, report } = await open(saved.bytes as Uint8Array);
    expect(report.readOnly).toBe(false);
    expect((await reopened.getProject()).methane).toEqual(before);
  });
});
