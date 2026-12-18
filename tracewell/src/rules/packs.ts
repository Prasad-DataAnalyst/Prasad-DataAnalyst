/**
 * The built-in rule packs and pack loading. Pack text is kept byte for byte, because its SHA-256 is
 * recorded in every project and export so a reviewer can see exactly which rules were applied.
 * A release of a built-in pack is never changed: a new release is a new file beside it (SAD
 * decision D-47), so a project replays its check runs with the releases they ran.
 */
import { sha256Hex } from '@tw/io';
import { EngineError, schemas, type RuleDef, type RulePack, type RulePackRef, tx } from '@tw/model';
import generic010Text from './packs/generic-dq-0.1.0.json?raw';
import generic020Text from './packs/generic-dq-0.2.0.json?raw';
import generic030Text from './packs/generic-dq-0.3.0.json?raw';
import ogmpText from './packs/ogmp-0.1.0.json?raw';
import system010Text from './packs/system-0.1.0.json?raw';
import system020Text from './packs/system-0.2.0.json?raw';

export function parseRulePack(json: unknown): RulePack {
  const checked = schemas.rulePack.safeParse(json);
  if (checked.success) return checked.data;
  const issue = checked.error.issues[0];
  const where = issue === undefined || issue.path.length === 0 ? 'the top level' : issue.path.join('.');
  throw new EngineError(
    'INVALID_INPUT',
    tx`The rule pack is not valid at ${where}: ${issue?.message ?? 'invalid value'}.`,
    tx`Correct the rule pack so it matches the rule-pack format.`,
    { path: where },
  );
}

export function rulePackRef(pack: RulePack, jsonText: string): RulePackRef {
  return { id: pack.id, version: pack.version, sha256: sha256Hex(jsonText) };
}

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    for (const child of Object.values(v)) deepFreeze(child);
    Object.freeze(v);
  }
  return v;
}

/** A release of a built-in pack: the pack, its file's exact text, and the reference a check run records. */
export interface BuiltinRelease {
  readonly pack: RulePack;
  readonly text: string;
  readonly ref: RulePackRef;
}

function release(text: string): BuiltinRelease {
  const pack = deepFreeze(parseRulePack(JSON.parse(text)));
  return Object.freeze({ pack, text, ref: Object.freeze(rulePackRef(pack, text)) });
}

/** The built-in packs a check run runs, in the order they run. */
export const CHECK_PACK_IDS: readonly string[] = Object.freeze(['tracewell.generic-dq', 'tracewell.system']);

/**
 * Every release of the built-in packs a check run runs, each pack's oldest first (SAD decision
 * D-47). Both engines carry the same files.
 */
export const BUILTIN_RELEASES: readonly BuiltinRelease[] = Object.freeze([
  release(generic010Text),
  release(generic020Text),
  release(generic030Text),
  release(system010Text),
  release(system020Text),
]);

function releasesOfEach(pick: (of: BuiltinRelease[]) => BuiltinRelease | undefined): readonly BuiltinRelease[] {
  return Object.freeze(
    CHECK_PACK_IDS.map((id) => {
      const found = pick(BUILTIN_RELEASES.filter((r) => r.pack.id === id));
      if (found === undefined) {
        throw new EngineError(
          'INTERNAL',
          tx`Tracewell carries no release of the built-in rule pack ${id}.`,
          tx`Reinstall Tracewell.`,
        );
      }
      return found;
    }),
  );
}

/** The releases a project created now runs: the latest of each built-in pack. */
export const LATEST_RELEASES: readonly BuiltinRelease[] = releasesOfEach((of) => of[of.length - 1]);

/**
 * The releases of a project whose creation recorded none: one made before decision D-47, when the
 * first releases were the only ones.
 */
export const FIRST_RELEASES: readonly BuiltinRelease[] = releasesOfEach((of) => of[0]);

/** The release a reference names (its ID, version and SHA-256), or undefined when this version does not carry it. */
export function builtinRelease(ref: RulePackRef): BuiltinRelease | undefined {
  return BUILTIN_RELEASES.find(
    (r) => r.ref.id === ref.id && r.ref.version === ref.version && r.ref.sha256 === ref.sha256,
  );
}

/** The latest releases' text, and the OGMP pack's (one release). */
export const BUILTIN_PACK_JSON: Record<'tracewell.generic-dq' | 'tracewell.system' | 'tracewell.ogmp', string> =
  Object.freeze({
    'tracewell.generic-dq': (LATEST_RELEASES[0] as BuiltinRelease).text,
    'tracewell.system': (LATEST_RELEASES[1] as BuiltinRelease).text,
    'tracewell.ogmp': ogmpText,
  });

/** The latest release of the generic data-quality pack. */
export const GENERIC_DQ: RulePack = (LATEST_RELEASES[0] as BuiltinRelease).pack;
/** The latest release of the system pack. */
export const SYSTEM_RULES: RulePack = (LATEST_RELEASES[1] as BuiltinRelease).pack;
/**
 * The coverage expected by OGMP 2.0 (FR-MET-11, FR-RUL-05, SAD decision D-39): coverage rules only,
 * which a reconciliation checks over its sites; check runs do not run it.
 */
export const OGMP_COVERAGE: RulePack = deepFreeze(parseRulePack(JSON.parse(ogmpText)));

export function findRule(packs: RulePack[], ruleId: string): { pack: RulePack; rule: RuleDef } | undefined {
  for (const pack of packs) {
    const rule = pack.rules.find((r) => r.id === ruleId);
    if (rule !== undefined) return { pack, rule };
  }
  return undefined;
}
