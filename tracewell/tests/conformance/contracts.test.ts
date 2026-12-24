/**
 * Conventions per contract and per rule-pack (FR-CNV-02, SAD decision D-23), and no mixing of
 * conventions within one calculation (FR-CNV-03): a dataset placed under a contract works to the
 * contract's conventions; a signed pack that states conventions runs only where they agree; and a
 * calculation that reads standard volumes at two reference conditions is refused.
 */
import { describe, expect, it } from 'vitest';
import type { EngineClient } from '@tw/engine-api';
import { readZip } from '@tw/io';
import type { AuditEntry, CheckSummary, Conventions, ExportResult, RulePackPolicy, StepInput } from '@tw/model';
import { NO_CONVENTIONS } from '@tw/model';
import { engineWithPolicy, importFixture, newProject } from './harness';
import { PACK, publisherKey, signPack } from './rulepack-signing';

const acme = publisherKey();
const policy: RulePackPolicy = { trustedKeys: [{ name: 'ACME', publicKey: acme.publicKey }], lockedVersions: {} };
const SI: Conventions = { ...NO_CONVENTIONS, standardConditions: 'std-15C-101.325kPa', energyUnit: 'GJ' };
const GSA: Conventions = { ...NO_CONVENTIONS, standardConditions: 'std-60F-14.696psia', energyUnit: 'MMBtu' };

async function refusal(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => 'no refusal',
    (e: { code: string; message: string; fix: string }) => ({ code: e.code, message: e.message, fix: e.fix }),
  );
}

async function openAcme(engine: EngineClient, datasetId: string): Promise<number> {
  const page = await engine.listIssues({ datasetId, ruleId: 'ACME-001', status: ['open'], limit: 1000 });
  return page.items.length;
}

describe('conventions per contract and per rule-pack', () => {
  it('places a dataset under a contract, runs a pack only where its conventions agree, and reverts both', async () => {
    const engine = engineWithPolicy(policy);
    try {
      await newProject(engine);
      const ds = await importFixture(engine, 'csv_null_markers.csv');
      await engine.decide({ kind: 'set_conventions', conventions: SI, reason: 'Group reporting basis' });
      // A pack that works to 15 °C and 101.325 kPa.
      const pack = { ...PACK, conventions: { ...NO_CONVENTIONS, standardConditions: 'std-15C-101.325kPa' } };
      const bytes = new TextEncoder().encode(signPack(pack, acme.privateKey, 'ACME Ltd'));
      await engine.installRulePack({ kind: 'bytes', bytes, name: 'acme.twrules' }, 'Methane reporting standard');
      const first = await engine.awaitJob<CheckSummary>(await engine.runChecks(ds.id));
      expect(first.packs.map((p) => p.id)).toEqual(['tracewell.generic-dq', 'tracewell.system', 'acme.methane']);
      expect(await openAcme(engine, ds.id)).toBeGreaterThan(0);

      // A sales agreement at 60 °F: the dataset under it is no longer what the pack works to.
      const [added] = await engine.decide({
        kind: 'set_contract',
        name: ' Buyer A GSA ',
        conventions: { ...GSA, tonneToEnergy: { factor: 52, unit: 'MMBtu/t', source: ' GSA clause 12.3 ' } },
        reason: 'Buyer A gas sales agreement',
      });
      expect(added).toMatchObject({
        action: 'contract.set',
        old: null,
        new: { name: 'Buyer A GSA', conventions: { ...GSA, tonneToEnergy: { source: 'GSA clause 12.3' } } },
      });
      const [placed] = await engine.decide({
        kind: 'assign_contract',
        datasetId: ds.id,
        contract: 'Buyer A GSA',
        reason: 'Metered for Buyer A',
      });
      expect(placed).toMatchObject({
        action: 'dataset.contract',
        target: { datasetId: ds.id },
        old: null,
        new: 'Buyer A GSA',
      });
      expect(await openAcme(engine, ds.id)).toBe(0);
      const second = await engine.awaitJob<CheckSummary>(await engine.runChecks(ds.id));
      expect(second.packs.map((p) => p.id)).toEqual(['tracewell.generic-dq', 'tracewell.system']);
      const project = await engine.getProject();
      expect(project.contracts.map((c) => c.name)).toEqual(['Buyer A GSA']);
      expect(project.datasets[0]?.contract).toBe('Buyer A GSA');
      // An export states the conventions the dataset works to: the contract's.
      const csv = await engine.awaitJob<ExportResult>(await engine.exportData({ datasetId: ds.id, profile: 'csv' }));
      expect(csv.manifest.conventions).toMatchObject({
        standardConditions: 'std-60F-14.696psia',
        energyUnit: 'MMBtu',
        tonneToEnergy: { factor: 52, unit: 'MMBtu/t', source: 'GSA clause 12.3' },
      });
      expect(readZip(csv.bytes as Uint8Array).readText('README.txt')).toContain(
        'standard conditions 60 °F and 14.696 psia',
      );

      // Every refusal.
      const decide = (d: unknown) => refusal(() => engine.decide(d as never));
      expect(await decide({ kind: 'set_contract', name: ' ', conventions: GSA, reason: 'x x x' })).toMatchObject({
        message: 'Name the contract.',
      });
      expect(
        await decide({ kind: 'set_contract', name: 'x'.repeat(81), conventions: GSA, reason: 'x x x' }),
      ).toMatchObject({
        message: "The contract's name is longer than 80 characters.",
      });
      expect(
        await decide({
          kind: 'set_contract',
          name: 'Bad',
          conventions: { ...GSA, energyUnit: 'therm' },
          reason: 'x x x',
        }),
      ).toMatchObject({
        message: 'The conventions are not valid: the energy unit "therm" is not one of "MMBtu", "GJ", "kWh".',
      });
      expect(
        await decide({
          kind: 'set_contract',
          name: 'Buyer A GSA',
          conventions: { ...GSA, tonneToEnergy: { factor: 52, unit: 'MMBtu/t', source: 'GSA clause 12.3' } },
          reason: 'x x x',
        }),
      ).toMatchObject({ message: 'Contract Buyer A GSA already works to these conventions.' });
      expect(
        await decide({ kind: 'set_contract', name: 'Buyer A GSA', conventions: null, reason: 'x x x' }),
      ).toMatchObject({
        message: `Dataset ${ds.id} works to contract Buyer A GSA, so the contract cannot be removed.`,
      });
      expect(await decide({ kind: 'set_contract', name: 'Nobody', conventions: null, reason: 'x x x' })).toMatchObject({
        code: 'NOT_FOUND',
        message: 'There is no contract named Nobody.',
      });
      expect(
        await decide({ kind: 'assign_contract', datasetId: ds.id, contract: 'Nobody', reason: 'x x x' }),
      ).toMatchObject({
        message: 'There is no contract named Nobody.',
      });
      expect(
        await decide({ kind: 'assign_contract', datasetId: ds.id, contract: 'Buyer A GSA', reason: 'x x x' }),
      ).toMatchObject({ message: `Dataset ${ds.id} already works to contract Buyer A GSA.` });
      expect(await decide({ kind: 'assign_contract', datasetId: 'd9', contract: null, reason: 'x x x' })).toMatchObject(
        {
          message: 'There is no dataset d9 in this project.',
        },
      );
      expect(await decide({ kind: 'set_contract', name: 'C', conventions: GSA, reason: ' ' })).toMatchObject({
        code: 'REASON_REQUIRED',
      });
      // The contract cannot be reverted away while a dataset is under it.
      expect(await decide({ kind: 'revert', seq: (added as AuditEntry).seq, reason: 'Not signed' })).toMatchObject({
        message: `Dataset ${ds.id} works to contract Buyer A GSA, which the revert would remove.`,
      });

      // Back under the project's conventions: the pack runs again.
      await engine.decide({ kind: 'revert', seq: (placed as AuditEntry).seq, reason: 'Metered for the group' });
      expect((await engine.getProject()).datasets[0]?.contract).toBeNull();
      expect(await openAcme(engine, ds.id)).toBeGreaterThan(0);
      await engine.decide({ kind: 'revert', seq: (added as AuditEntry).seq, reason: 'Not signed' });
      expect((await engine.getProject()).contracts).toEqual([]);
    } finally {
      engine.close();
    }
  });

  it('refuses a calculation that mixes standard conditions', async () => {
    const engine = engineWithPolicy(policy);
    try {
      await newProject(engine);
      const ds = await importFixture(engine, 'csv_null_markers.csv');
      const id = async (name: string) => (await engine.getSchema(ds.id)).columns.find((c) => c.name === name)?.id ?? '';
      const [gas, oil] = [await id('Gas'), await id('Oil')];
      // The oil column read as a standard volume rate at 15 °C.
      await engine.decide({
        kind: 'override_detection',
        datasetId: ds.id,
        columnId: oil,
        property: 'unit',
        value: 'Sm3/d',
        reason: 'Metered at standard conditions',
      });
      const calculated = (name: string, op: 'divide' | 'multiply'): StepInput => ({
        kind: 'calculate',
        name,
        expression: { op, left: { column: gas }, right: { column: oil } },
      });
      const ratio = calculated('Ratio', 'divide');
      const message =
        'Gas is at 60 °F and 14.696 psia and Oil at 15 °C and 101.325 kPa: one calculation cannot mix standard conditions.';
      expect(await engine.previewStep(ds.id, ratio)).toMatchObject({
        ok: false,
        error: { message, fix: 'Calculate with values at one set of conditions.' },
      });
      expect(await refusal(async () => engine.awaitJob(await engine.applyStep(ds.id, ratio, 'Ratio')))).toMatchObject({
        message,
      });
      // Nor a volume at one set of conditions with a calorific value by a volume at another (D-53).
      await engine.decide({
        kind: 'override_detection',
        datasetId: ds.id,
        columnId: oil,
        property: 'unit',
        value: 'MJ/Nm3',
        reason: 'Read as a calorific value for this test',
      });
      expect(await engine.previewStep(ds.id, calculated('Energy', 'multiply'))).toMatchObject({
        ok: false,
        error: {
          message:
            'Gas is at 60 °F and 14.696 psia and Oil at 0 °C and 101.325 kPa: one calculation cannot mix standard conditions.',
        },
      });
    } finally {
      engine.close();
    }
  });
});
