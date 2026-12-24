/** Projects saved before SAD decision D-53 open as they were saved, on every engine. */
import { readFileSync } from 'node:fs';
import { opensAsBeforeD53, savedBeforeD53 } from './earlier-units';
import { defineConformance } from './harness';

const FIRST_REGISTRY = new URL('../../src/units/registry-2026.1.json', import.meta.url);

defineConformance('a project saved before the unit names of release 2026.2 opens as it was', async (engine, fresh) => {
  const bytes = await savedBeforeD53(engine, readFileSync(FIRST_REGISTRY, 'utf8'));
  const opener = await fresh();
  try {
    await opensAsBeforeD53(opener, bytes);
  } finally {
    opener.close();
  }
});
