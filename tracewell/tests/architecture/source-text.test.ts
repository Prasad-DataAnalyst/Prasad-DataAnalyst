/**
 * Source files hold no bidirectional control characters, which can make code read differently from
 * how it runs ("Trojan Source", CVE-2021-42574). Code that needs one, such as the right-to-left
 * pseudo-locale (UI-09), writes it as an escape (\u202e). Test data under fixtures may hold them.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCANNED = ['src', 'scripts', 'tests', 'crates/tracewell-engine/src'];
const CODE = /\.(ts|tsx|js|mjs|cjs|rs|css|html|json|py)$/;
const SKIP = new Set(['node_modules', 'target', 'dist', '__fixtures__']);
const BIDI = /[\u202a-\u202e\u2066-\u2069]/;

function files(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...files(path));
    else if (CODE.test(entry.name)) out.push(path);
  }
  return out;
}

describe('source text', () => {
  it('has no bidirectional control characters', () => {
    const found: string[] = [];
    for (const top of SCANNED) {
      for (const file of files(join(ROOT, top))) {
        readFileSync(file, 'utf8')
          .split('\n')
          .forEach((line, i) => {
            if (BIDI.test(line)) found.push(`${relative(ROOT, file)}:${i + 1}`);
          });
      }
    }
    expect(found).toEqual([]);
  });
});
