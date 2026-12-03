/**
 * Sites and assets (FR-PRJ-05, SAD decision D-30): a dataset placed at a site and an asset, moved,
 * reverted, kept through a project file and taken off its site, with no value changed; and every
 * refusal.
 */
import { expect } from 'vitest';
import type { AuditEntry, ProjectOpenReport, SaveResult } from '@tw/model';
import { PROFILE, defineConformance, importFixture, newProject } from './harness';

async function refusal(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => 'no refusal',
    (e: { code: string; message: string; fix: string }) => ({ code: e.code, message: e.message, fix: e.fix }),
  );
}

defineConformance(
  'places datasets at sites and assets, refuses what is not a place and keeps them in the project file',
  async (engine, fresh) => {
    await newProject(engine);
    const ds = await importFixture(engine, 'csv_well_daily_golden.csv');
    const rows = () => engine.getRows({ datasetId: ds.id, stage: 'working', offset: 0, limit: 1000 });
    const before = await rows();
    const placeOf = async () => (await engine.getProject()).datasets[0]?.place;
    const [placed] = await engine.decide({
      kind: 'place_dataset',
      datasetId: ds.id,
      site: ' North Field ',
      asset: ' Well NF-7 ',
      reason: 'Metered at the wellhead',
    });
    expect(placed).toMatchObject({
      action: 'dataset.place',
      target: { datasetId: ds.id },
      old: null,
      new: { site: 'North Field', asset: 'Well NF-7' },
      reason: 'Metered at the wellhead',
    });
    expect(await placeOf()).toEqual({ site: 'North Field', asset: 'Well NF-7' });
    expect(await rows()).toEqual(before);

    const decide = (d: unknown) => refusal(() => engine.decide(d as never));
    const place = (site: unknown, asset: unknown, reason = 'x x x') =>
      decide({ kind: 'place_dataset', datasetId: ds.id, site, asset, reason });
    expect(await place('North Field', 'Well NF-7')).toEqual({
      code: 'INVALID_INPUT',
      message: `Dataset ${ds.id} is already there.`,
      fix: 'Choose another site or asset, or close the dialog.',
    });
    expect(await place(' ', null)).toEqual({
      code: 'INVALID_INPUT',
      message: 'Name the site.',
      fix: "Type the site's name, or choose no site.",
    });
    expect(await place('North Field', '')).toMatchObject({
      message: 'Name the asset.',
      fix: "Type the asset's name, or choose no asset.",
    });
    expect(await place('x'.repeat(81), null)).toMatchObject({
      message: "The site's name is longer than 80 characters.",
      fix: 'Shorten the name.',
    });
    expect(await place('North Field', 'x'.repeat(81))).toMatchObject({
      message: "The asset's name is longer than 80 characters.",
    });
    expect(await place(null, 'Well NF-7')).toEqual({
      code: 'INVALID_INPUT',
      message: 'An asset is named, but no site: an asset is always at a site.',
      fix: "Name the asset's site, or choose no asset.",
    });
    expect(await place('North Field', null, ' ')).toMatchObject({ code: 'REASON_REQUIRED' });
    expect(
      await decide({ kind: 'place_dataset', datasetId: 'd9', site: 'North Field', asset: null, reason: 'x x x' }),
    ).toMatchObject({ code: 'NOT_FOUND', message: 'There is no dataset d9 in this project.' });
    await engine.setProfile({ id: 'u_jane', name: 'Jane', role: 'Reviewer' });
    expect(await place('South Field', null)).toEqual({
      code: 'ROLE_NOT_ALLOWED',
      message: 'Jane is working as a Reviewer, who cannot place datasets at sites and assets.',
      fix: 'Switch to an Analyst profile to place datasets at sites and assets.',
    });
    await engine.setProfile({ ...PROFILE });

    // At the site itself, then back at the asset by a revert.
    const [moved] = await engine.decide({
      kind: 'place_dataset',
      datasetId: ds.id,
      site: 'North Field',
      asset: null,
      reason: 'Allocated across the field',
    });
    expect(moved).toMatchObject({
      old: { site: 'North Field', asset: 'Well NF-7' },
      new: { site: 'North Field', asset: null },
    });
    await engine.decide({
      kind: 'revert',
      seq: (moved as AuditEntry).seq,
      reason: 'Metered at the wellhead after all',
    });
    expect(await placeOf()).toEqual({ site: 'North Field', asset: 'Well NF-7' });

    // A project file keeps the place.
    const saved = await engine.awaitJob<SaveResult>(await engine.saveProject());
    const other = await fresh();
    try {
      const report = await other.awaitJob<ProjectOpenReport>(
        await other.openProject({ kind: 'bytes', bytes: saved.bytes as Uint8Array, name: saved.fileName }),
      );
      expect(report.checks.filter((c) => !c.ok)).toEqual([]);
      expect((await other.getProject()).datasets[0]?.place).toEqual({ site: 'North Field', asset: 'Well NF-7' });
    } finally {
      other.close();
    }

    // At no site.
    await engine.decide({ kind: 'place_dataset', datasetId: ds.id, site: null, asset: null, reason: 'Not one field' });
    expect(await placeOf()).toBeNull();
    expect(await place(null, null)).toMatchObject({ message: `Dataset ${ds.id} is already at no site.` });
    expect(await rows()).toEqual(before);
  },
);
