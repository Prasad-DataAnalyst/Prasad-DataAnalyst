/**
 * The register of calculation methods (FR-PRC-05, SAD decision D-42) through the engine protocol on
 * every engine: listMethods gives the register as its file states it, and every dataset case gives
 * what the register expects.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect } from 'vitest';
import { schemas, type DatasetCase, type MethodRegisterFile } from '@tw/model';
import { defineConformance } from './harness';
import { checkDatasetCase, runDatasetCase } from './methods';

const FILE_TEXT = readFileSync(new URL('../../src/engine/methods-2026.10.json', import.meta.url), 'utf8');
const FILE = schemas.methodRegister.parse(JSON.parse(FILE_TEXT)) as MethodRegisterFile;

const DATASET_CASES: { method: string; c: DatasetCase }[] = FILE.methods.flatMap((m) =>
  m.cases.flatMap((c) => (c.kind === 'dataset' ? [{ method: m.id, c }] : [])),
);

defineConformance('methods: the register of calculation methods, as its file states it', async (engine) => {
  const register = await engine.listMethods();
  expect(register.sha256).toBe(createHash('sha256').update(FILE_TEXT, 'utf8').digest('hex'));
  const { format: _format, ...stated } = FILE;
  expect(register).toEqual({ ...stated, sha256: register.sha256 });
});

for (const { method, c } of DATASET_CASES) {
  defineConformance(`methods: ${method}, ${c.title}`, async (engine) => {
    checkDatasetCase(c, await runDatasetCase(engine, c));
  });
}
