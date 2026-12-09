import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '@tw/io';
import { technologyProblem } from '@tw/model';
import { LIBRARY_BASIS, TECHNOLOGY_LIBRARY, defaultTechnologies } from './index';

const DIR = 'src/methane';

describe('the built-in technology library (FR-MET-01)', () => {
  it('is one file per version, named by its version, whose digest it states', () => {
    const files = readdirSync(DIR).filter((f) => /^technologies-.*\.json$/.test(f));
    expect(files).toEqual([`technologies-${TECHNOLOGY_LIBRARY.version}.json`]);
    const text = readFileSync(join(DIR, files[0] as string), 'utf8');
    expect(TECHNOLOGY_LIBRARY.sha256).toBe(sha256Hex(text));
    expect(LIBRARY_BASIS).toContain('90% probability of detection');
  });

  it('holds valid technologies with unique IDs, each stated value with a reference', () => {
    const ids = TECHNOLOGY_LIBRARY.technologies.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const t of TECHNOLOGY_LIBRARY.technologies) {
      expect(technologyProblem(t), t.id).toBeNull();
      expect(t.references.length, t.id).toBeGreaterThan(0);
      expect(t.note.length, t.id).toBeGreaterThan(0);
    }
  });

  it('gives each project its own copy', () => {
    const copy = defaultTechnologies();
    expect(copy).toEqual(TECHNOLOGY_LIBRARY.technologies);
    expect(Object.isFrozen(copy[0])).toBe(false);
    expect(Object.isFrozen(TECHNOLOGY_LIBRARY.technologies[0])).toBe(true);
  });
});
