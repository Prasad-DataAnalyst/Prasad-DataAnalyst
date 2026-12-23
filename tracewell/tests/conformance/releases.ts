/**
 * Project files as a version of Tracewell before SAD decision D-47 saved them, for the parity
 * suite: the creation entry names no releases of the built-in rule packs, so the project runs the
 * first ones, and the file stores those releases. A browser test loads this file as well, so it
 * imports no test runner.
 */
import { AuditLog } from '@tw/audit';
import type { JsonValue } from '@tw/model';
import { readTwp, writeTwp } from '@tw/project';
import { FIRST_RELEASES } from '@tw/rules';

/**
 * The project in `bytes` (saved before any check run) with its creation entry stripped of the
 * releases it names and the chain linked again, storing the first releases. A native engine's
 * saved data is left out, so the project is rebuilt from its original files.
 */
export function beforeD47(bytes: Uint8Array): Uint8Array {
  const twp = readTwp(bytes);
  if (twp.manifest === null || twp.auditJsonl === null || twp.unitRegistry === null) {
    throw new Error('The project file cannot be read.');
  }
  const { entries: _entries, format: _format, formatVersion: _version, caches: _caches, ...manifest } = twp.manifest;
  const { log } = AuditLog.fromJsonl(manifest.projectId, twp.auditJsonl);
  const rebuilt = new AuditLog(manifest.projectId);
  for (const e of log.entries()) {
    if (e.action === 'check.run') throw new Error('Save the project before any check run.');
    const { seq: _seq, at, actor, prev: _prev, hash: _hash, payload, ...draft } = e;
    let p = (payload ?? {}) as Record<string, JsonValue>;
    if (e.action === 'project.create') {
      const { rulePacks: _rulePacks, ...rest } = p;
      p = rest;
    }
    rebuilt.append({ ...draft, payload: p }, at, actor);
  }
  return writeTwp({
    manifest: { ...manifest, auditHead: rebuilt.head },
    originals: [...twp.originals.values()],
    auditJsonl: rebuilt.toJsonl(),
    rulePacks: FIRST_RELEASES.map((r) => ({ ref: { ...r.ref }, json: r.text })),
    unitRegistry: twp.unitRegistry,
  });
}
