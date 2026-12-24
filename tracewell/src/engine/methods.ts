/**
 * The register of calculation methods (FR-PRC-05, SAD decision D-42): each method the engines
 * compute with, its sources, the range it applies to and its reference cases. The file is kept
 * byte for byte and never edited once released: listMethods states its version and SHA-256, and a
 * change is a new version. The native engine reads the same file (methods.rs), and both engines'
 * tests run its cases (methods.test.ts here, the conformance suite for the dataset cases).
 */
import { sha256Hex } from '@tw/io';
import { schemas, type MethodRegister, type MethodRegisterFile } from '@tw/model';
import registerText from './methods-2026.10.json?raw';

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    for (const child of Object.values(v)) deepFreeze(child);
    Object.freeze(v);
  }
  return v;
}

/** Reads a register's file, refusing one that is not valid or that lists a method twice. */
export function loadMethodRegister(text: string): MethodRegisterFile {
  const parsed = schemas.methodRegister.safeParse(JSON.parse(text));
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first === undefined ? '' : ` at ${first.path.join('.')}: ${first.message}`;
    throw new Error(`The register of calculation methods is not valid${where}`);
  }
  const ids = new Set<string>();
  for (const m of parsed.data.methods) {
    if (ids.has(m.id)) throw new Error(`The register of calculation methods lists ${m.id} twice.`);
    ids.add(m.id);
  }
  return parsed.data;
}

const FILE = loadMethodRegister(registerText);

/** The register: its file's version and SHA-256, and its methods in order. */
export const METHOD_REGISTER: Readonly<MethodRegister> = deepFreeze({
  version: FILE.version,
  sha256: sha256Hex(registerText),
  basis: FILE.basis,
  methods: FILE.methods,
});

/** A copy of the register, as listMethods gives it. */
export function listMethods(): MethodRegister {
  return structuredClone(METHOD_REGISTER) as MethodRegister;
}
