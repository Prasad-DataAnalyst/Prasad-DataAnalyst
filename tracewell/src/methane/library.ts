/**
 * The built-in methane technology library (FR-MET-01, SAD decision D-34): cited defaults that a
 * project starts with and may edit. The file is kept byte for byte and never edited once released:
 * its version and SHA-256 are stated with the project's library, and a change is a new version.
 * The native engine reads the same file (methane.rs).
 */
import { sha256Hex } from '@tw/io';
import { technologyProblem, recordedTechnology, type MethaneSummary, type MethaneTechnology } from '@tw/model';
import libraryText from './technologies-2026.1.json?raw';

interface LibraryFile {
  format: string;
  version: string;
  basis: string;
  technologies: MethaneTechnology[];
}

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    for (const child of Object.values(v)) deepFreeze(child);
    Object.freeze(v);
  }
  return v;
}

function load(text: string): LibraryFile {
  const file = JSON.parse(text) as LibraryFile;
  if (file.format !== 'tracewell-methane-technologies') throw new Error('The technology library has another format.');
  const ids = new Set<string>();
  for (const t of file.technologies) {
    const problem = technologyProblem(t);
    if (problem !== null) throw new Error(`The technology library is not valid: ${problem.text}.`);
    if (ids.has(t.id)) throw new Error(`The technology library lists ${t.id} twice.`);
    ids.add(t.id);
  }
  return { ...file, technologies: file.technologies.map(recordedTechnology) };
}

const FILE = deepFreeze(load(libraryText));

/** The built-in library: its version, the SHA-256 of its file, and its technologies in order. */
export const TECHNOLOGY_LIBRARY: Readonly<MethaneSummary['library']> = deepFreeze({
  version: FILE.version,
  sha256: sha256Hex(libraryText),
  technologies: FILE.technologies,
});

/** What the library's values mean, as its file states it. */
export const LIBRARY_BASIS: string = FILE.basis;

/** The technologies a new project starts with: the built-in ones, as copies a project may change. */
export function defaultTechnologies(): MethaneTechnology[] {
  return structuredClone(TECHNOLOGY_LIBRARY.technologies) as MethaneTechnology[];
}
