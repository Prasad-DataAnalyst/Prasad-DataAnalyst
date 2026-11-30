// @ts-check
/**
 * Software bill of materials and third-party licence texts (NFR-08, SAD decision D-24).
 *
 * Each edition ships two files beside its web bundle:
 *   - sbom.cdx.json: a CycloneDX 1.6 bill of materials naming every open-source component, with
 *     its version, package URL, licence, checksum and what it depends on;
 *   - third-party-licences.txt: the licence text each component is distributed with.
 * The Lite edition ships the web bundle: every production package in package-lock.json. The
 * Desktop edition also ships the native engine: every crate its release build compiles for this
 * machine's platform, read from `cargo metadata` and the build's Cargo.lock.
 *
 * Both files are reproducible from the lockfiles: no timestamps, no serial number, every list
 * sorted. A component without a licence, a checksum or a licence text is a problem, never a gap
 * in the files: the build fails until it is fixed. A package that ships no licence file gets its
 * text from licence-texts/<ecosystem>/<name>.txt.
 *
 * The Vite build writes the Lite pair into dist/. Packaging the Desktop edition runs
 *   node scripts/sbom.mjs --edition desktop --out dist
 * after the engine's release build, which replaces the pair. Without --out the script builds both
 * pairs, checks them and prints a summary: the pipeline's sbom stage.
 *
 * Usage: node scripts/sbom.mjs [--edition lite|desktop --out <folder>]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED, RUST_ALSO_ALLOWED, crateLicence, declaredLicence, isAllowedExpression } from './check-licences.mjs';
import { isEntryScript } from './is-entry.mjs';

export const BOM_FILE = 'sbom.cdx.json';
export const LICENCES_FILE = 'third-party-licences.txt';
/** The bill's reference for the product itself and for its native engine. */
export const PRODUCT_REF = 'tracewell';
export const ENGINE_REF = 'tracewell-engine';

const DEFAULT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const ENGINE_MANIFEST = join('crates', 'tracewell-engine', 'Cargo.toml');
const SINGLE_ID = /^[\w.+-]+$/;
const NPM_IDS = new Set(ALLOWED.filter((entry) => SINGLE_ID.test(entry)));
const CRATE_IDS = new Set([...NPM_IDS, ...RUST_ALSO_ALLOWED]);
const SRI_ALGORITHMS = /** @type {const} */ ({
  sha1: 'SHA-1',
  sha256: 'SHA-256',
  sha384: 'SHA-384',
  sha512: 'SHA-512',
});

/**
 * @typedef {'lite' | 'desktop'} Edition
 * @typedef {{ alg: string; content: string }} Hash
 * @typedef {{
 *   ref: string;
 *   ecosystem: 'npm' | 'cargo';
 *   type: 'library' | 'application';
 *   name: string;
 *   version: string;
 *   licence: string;
 *   hashes: Hash[];
 *   purl: string | null;
 *   dependsOn: string[];
 *   dir: string | null;
 *   buildOnly: boolean;
 * }} Part
 * @typedef {{ parts: Part[]; direct: string[] }} Side
 * @typedef {{ name: string; version: string; description: string; licence: string; author: string }} Product
 * @typedef {{
 *   name?: string; version?: string; license?: unknown; licenses?: unknown; integrity?: string;
 *   dev?: boolean; link?: boolean;
 *   dependencies?: Record<string, string>; optionalDependencies?: Record<string, string>;
 *   peerDependencies?: Record<string, string>;
 * }} LockEntry
 * @typedef {{ packages?: Record<string, LockEntry> }} NpmLock
 * @typedef {{
 *   id: string; name: string; version: string; license?: string | null; manifest_path: string;
 *   targets?: { kind: string[] }[];
 * }} CargoPackage
 * @typedef {{ id: string; deps?: { pkg: string; dep_kinds?: { kind: string | null }[] }[] }} CargoNode
 * @typedef {{ packages: CargoPackage[]; resolve?: { root?: string | null; nodes: CargoNode[] } | null }} CargoMetadata
 */

/**
 * Orders by UTF-16 code units, the same on every machine and locale.
 * @param {string} a
 * @param {string} b
 */
const byCode = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The package URL of an npm package: pkg:npm/%40scope/name@version.
 * @param {string} name
 * @param {string} version
 */
export function npmPurl(name, version) {
  const slash = name.startsWith('@') ? name.indexOf('/') : -1;
  const namespace = slash < 0 ? '' : `${encodeURIComponent(name.slice(0, slash))}/`;
  return `pkg:npm/${namespace}${encodeURIComponent(name.slice(slash + 1))}@${encodeURIComponent(version)}`;
}

/**
 * Checksums from a subresource-integrity string such as npm's "sha512-<base64>", as hex.
 * @param {string | undefined} integrity
 * @returns {Hash[]}
 */
export function integrityHashes(integrity) {
  return (integrity ?? '').split(/\s+/).flatMap((sri) => {
    const m = /^(sha1|sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})$/.exec(sri);
    if (m === null) return [];
    const alg = SRI_ALGORITHMS[/** @type {keyof typeof SRI_ALGORITHMS} */ (m[1])];
    return [{ alg, content: Buffer.from(/** @type {string} */ (m[2]), 'base64').toString('hex') }];
  });
}

/**
 * The lockfile key npm would load `name` from when the package at `from` requires it: its own
 * node_modules first, then each enclosing one up to the project's.
 * @param {Record<string, LockEntry>} packages
 * @param {string} from  lockfile key of the requiring package; '' for the project
 * @param {string} name
 * @returns {string | null}
 */
export function resolveNpm(packages, from, name) {
  let base = from;
  for (;;) {
    const key = `${base === '' ? '' : `${base}/`}node_modules/${name}`;
    if (packages[key] !== undefined) return key;
    if (base === '') return null;
    const cut = base.lastIndexOf('/node_modules/');
    base = cut < 0 ? '' : base.slice(0, cut);
  }
}

/**
 * The npm side of the bill: each production package in the lockfile once, with the packages it
 * loads. Development packages are never shipped and are left out.
 * @param {NpmLock} lock
 * @param {string} root  folder holding node_modules, for the licence texts
 * @returns {Side}
 */
export function npmSide(lock, root) {
  const packages = lock.packages ?? {};
  /** @param {string} key */
  const nameOf = (key) => packages[key]?.name ?? key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
  /** @param {string} key */
  const refOf = (key) => npmPurl(nameOf(key), packages[key]?.version ?? '');
  /** @param {string} from @param {Record<string, string> | undefined} deps */
  const loads = (from, deps) =>
    Object.keys(deps ?? {})
      .map((name) => resolveNpm(packages, from, name))
      .filter((key) => key !== null && packages[key]?.dev !== true)
      .map((key) => refOf(/** @type {string} */ (key)));
  /** @type {Map<string, Part>} */
  const parts = new Map();
  for (const [key, entry] of Object.entries(packages)) {
    if (!key.includes('node_modules/') || entry.dev === true || entry.link === true) continue;
    const ref = refOf(key);
    const dependsOn = loads(key, { ...entry.dependencies, ...entry.optionalDependencies, ...entry.peerDependencies });
    const known = parts.get(ref);
    if (known !== undefined) {
      known.dependsOn = [...new Set([...known.dependsOn, ...dependsOn])];
      continue;
    }
    const licence = declaredLicence({ license: entry.license, licenses: entry.licenses });
    parts.set(ref, {
      ref,
      ecosystem: 'npm',
      type: 'library',
      name: nameOf(key),
      version: entry.version ?? '',
      licence: licence === 'UNKNOWN' ? '' : licence,
      hashes: integrityHashes(entry.integrity),
      purl: ref,
      dependsOn,
      dir: join(root, key),
      buildOnly: false,
    });
  }
  return { parts: [...parts.values()], direct: loads('', packages['']?.dependencies) };
}

/**
 * Each crate's checksum by name@version, from a Cargo.lock.
 * @param {string} lockText
 * @returns {Map<string, string>}
 */
export function cargoChecksums(lockText) {
  /** @type {Map<string, string>} */
  const sums = new Map();
  for (const block of lockText.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    /** @param {string} key */
    const field = (key) => new RegExp(`^${key} = "([^"]*)"\\s*$`, 'm').exec(block)?.[1];
    const [name, version, checksum] = [field('name'), field('version'), field('checksum')];
    if (name !== undefined && version !== undefined && checksum !== undefined) sums.set(`${name}@${version}`, checksum);
  }
  return sums;
}

/**
 * The crates reachable from `start` through the dependency edges `follow` accepts.
 * @param {string} start
 * @param {(id: string) => string[]} follow
 * @returns {Set<string>}
 */
function reach(start, follow) {
  const reached = new Set([start]);
  const queue = [start];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    for (const dep of follow(id)) {
      if (!reached.has(dep)) {
        reached.add(dep);
        queue.push(dep);
      }
    }
  }
  return reached;
}

/**
 * The crate side of the bill: the native engine and every crate it reaches through normal and
 * build dependencies. A crate reached only through a build script or a procedural macro runs
 * while the engine compiles and is not in the binary: it is listed, marked build-only. Dev-
 * dependencies only build tests and are left out.
 * @param {CargoMetadata} metadata  `cargo metadata`, filtered to the platform being built
 * @param {Map<string, string>} checksums  from the same build's Cargo.lock
 * @returns {Side}
 */
export function crateSide(metadata, checksums) {
  const rootId = metadata.resolve?.root;
  if (rootId === undefined || rootId === null) throw new Error('cargo metadata has no resolved root crate.');
  const byId = new Map(metadata.packages.map((p) => [p.id, p]));
  const nodes = new Map((metadata.resolve?.nodes ?? []).map((n) => [n.id, n]));
  /** @param {string} id @param {(kind: string | null) => boolean} accept */
  const deps = (id, accept) =>
    (nodes.get(id)?.deps ?? [])
      .filter((d) => (d.dep_kinds ?? [{ kind: null }]).some((k) => accept(k.kind)))
      .map((d) => d.pkg);
  /** @param {string} id */
  const isMacro = (id) => (byId.get(id)?.targets ?? []).some((t) => t.kind.includes('proc-macro'));
  /** @param {string} id */
  const refOf = (id) => {
    const p = byId.get(id);
    if (p === undefined) throw new Error(`cargo metadata does not describe ${id}.`);
    return id === rootId ? ENGINE_REF : `pkg:cargo/${encodeURIComponent(p.name)}@${encodeURIComponent(p.version)}`;
  };
  /** @param {string} id */
  const built = (id) => deps(id, (kind) => kind !== 'dev');
  const linked = reach(rootId, (id) => deps(id, (kind) => kind === null).filter((dep) => !isMacro(dep)));
  const parts = [...reach(rootId, built)].map((id) => {
    const p = /** @type {CargoPackage} */ (byId.get(id));
    const checksum = checksums.get(`${p.name}@${p.version}`);
    return /** @type {Part} */ ({
      ref: refOf(id),
      ecosystem: 'cargo',
      type: id === rootId ? 'application' : 'library',
      name: p.name,
      version: p.version,
      licence: crateLicence(p.license),
      hashes: checksum === undefined ? [] : [{ alg: 'SHA-256', content: checksum }],
      purl: id === rootId ? null : refOf(id),
      dependsOn: built(id).map(refOf),
      dir: id === rootId ? null : dirname(p.manifest_path),
      buildOnly: !linked.has(id),
    });
  });
  return { parts, direct: [ENGINE_REF] };
}

/**
 * @param {Part} p
 */
function component(p) {
  const slash = p.ecosystem === 'npm' && p.name.startsWith('@') ? p.name.indexOf('/') : -1;
  return {
    type: p.type,
    'bom-ref': p.ref,
    ...(slash < 0 ? {} : { group: p.name.slice(0, slash) }),
    name: p.name.slice(slash + 1),
    version: p.version,
    // CycloneDX's word for a component that is not part of what runs: here, used only to build.
    ...(p.buildOnly ? { scope: 'excluded' } : {}),
    ...(p.licence === '' ? {} : { licenses: [{ expression: p.licence }] }),
    ...(p.hashes.length === 0 ? {} : { hashes: p.hashes }),
    ...(p.purl === null ? {} : { purl: p.purl }),
  };
}

/**
 * The CycloneDX 1.6 bill of materials of one edition.
 * @param {{ product: Product; edition: Edition; sides: Side[]; platform?: string }} input
 */
export function buildBom({ product, edition, sides, platform }) {
  const parts = sides.flatMap((s) => s.parts).sort((a, b) => byCode(a.ref, b.ref));
  const direct = [...new Set(sides.flatMap((s) => s.direct))].sort(byCode);
  return {
    $schema: 'http://cyclonedx.org/schema/bom-1.6.schema.json',
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    version: 1,
    metadata: {
      lifecycles: [{ phase: 'build' }],
      component: {
        type: 'application',
        'bom-ref': PRODUCT_REF,
        authors: [{ name: product.author }],
        name: product.name,
        version: product.version,
        description: `${product.description} ${edition === 'lite' ? 'Lite' : 'Desktop'} edition.`,
        licenses: [{ expression: product.licence }],
      },
      properties: [
        { name: 'tracewell:edition', value: edition },
        ...(platform === undefined ? [] : [{ name: 'tracewell:platform', value: platform }]),
      ],
    },
    components: parts.map(component),
    dependencies: [
      { ref: PRODUCT_REF, dependsOn: direct },
      ...parts.map((p) => ({ ref: p.ref, dependsOn: [...new Set(p.dependsOn)].sort(byCode) })),
    ],
  };
}

/** @typedef {ReturnType<typeof buildBom>} Bom */

/**
 * What makes a bill incomplete: a component without an allowed licence or (for a third-party
 * one) a checksum, a reference used twice or pointing nowhere, and a component nothing needs.
 * @param {Bom} bom
 * @returns {string[]}
 */
export function checkBom(bom) {
  /** @type {string[]} */
  const problems = [];
  const refs = new Set([PRODUCT_REF]);
  for (const c of bom.components) {
    const label = `${c.group === undefined ? '' : `${c.group}/`}${c.name}@${c.version}`;
    if (refs.has(c['bom-ref'])) problems.push(`${label} is listed twice.`);
    refs.add(c['bom-ref']);
    const expression = c.licenses?.[0]?.expression;
    const ids = c.purl?.startsWith('pkg:cargo/') ? CRATE_IDS : NPM_IDS;
    if (expression === undefined) problems.push(`${label} declares no licence.`);
    else if (!isAllowedExpression(expression, ids))
      problems.push(`${label} is under ${expression}, which is not allowed.`);
    if (c.purl !== undefined && (c.hashes ?? []).length === 0)
      problems.push(`${label} has no checksum in its lockfile.`);
  }
  const needed = new Set();
  for (const d of bom.dependencies) {
    if (!refs.has(d.ref)) problems.push(`The dependencies name ${d.ref}, which is not a component.`);
    for (const on of d.dependsOn) {
      if (!refs.has(on)) problems.push(`${d.ref} depends on ${on}, which is not a component.`);
      needed.add(on);
    }
  }
  for (const c of bom.components) {
    if (!needed.has(c['bom-ref'])) problems.push(`${c['bom-ref']} is listed but nothing depends on it.`);
  }
  return problems;
}

/**
 * The bill as the file ships it.
 * @param {Bom} bom
 */
export function bomText(bom) {
  return `${JSON.stringify(bom, null, 2)}\n`;
}

/**
 * The licence, copying and notice files a package or crate folder ships, by name.
 * @param {string} dir
 * @returns {string[]}
 */
export function licenceFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^(licen[cs]e|copying|notice)/i.test(name) && statSync(join(dir, name)).isFile())
    .sort(byCode);
}

/**
 * The text a component is distributed under: its own licence files, else the copy kept in
 * licence-texts/<ecosystem>/<name>.txt for a package that ships none; null when neither exists.
 * @param {Part} p
 * @param {string} root
 * @returns {string | null}
 */
export function licenceTextOf(p, root) {
  /** @param {string} path */
  const read = (path) => readFileSync(path, 'utf8').replace(/\r\n?/g, '\n').replace(/\s+$/, '');
  if (p.dir !== null) {
    const files = licenceFiles(p.dir);
    if (files.length > 0) {
      const dir = p.dir;
      return files
        .map((name) => (files.length === 1 ? read(join(dir, name)) : `${name}:\n\n${read(join(dir, name))}`))
        .join('\n\n');
    }
  }
  const kept = join(root, 'licence-texts', p.ecosystem, `${p.name}.txt`);
  return existsSync(kept) ? read(kept) : null;
}

/**
 * The third-party licences file of one edition, and the components it has no text for.
 * @param {{ product: Product; edition: Edition; sides: Side[]; root: string }} input
 * @returns {{ text: string; missing: string[] }}
 */
export function licencesText({ product, edition, sides, root }) {
  const parts = sides
    .flatMap((s) => s.parts)
    .filter((p) => p.purl !== null && !p.buildOnly)
    .sort((a, b) => byCode(a.ref, b.ref));
  const heavy = '='.repeat(80);
  const light = '-'.repeat(80);
  /** @type {string[]} */
  const missing = [];
  const sections = parts.map((p) => {
    const text = licenceTextOf(p, root);
    if (text === null)
      missing.push(
        `${p.name}@${p.version} ships no licence text: add one to licence-texts/${p.ecosystem}/${p.name}.txt.`,
      );
    const kind = p.ecosystem === 'npm' ? 'npm package' : 'Rust crate';
    return [
      heavy,
      `${p.name} ${p.version} (${kind})`,
      `Licence: ${p.licence || 'none declared'}`,
      light,
      text ?? '(no licence text)',
      '',
    ].join('\n');
  });
  const head = [
    `Third-party licences: Tracewell Data Workbench ${product.version}, ${edition === 'lite' ? 'Lite' : 'Desktop'} edition`,
    '',
    'Tracewell includes the open-source components below, unmodified. Each is listed with its',
    'version, its licence and the licence text it is distributed with. sbom.cdx.json, beside this',
    'file, lists the same components with their checksums and what each depends on.',
    '',
  ];
  return { text: `${[...head, ...sections].join('\n')}`, missing };
}

/**
 * The product as package.json describes it.
 * @param {string} root
 * @returns {Product}
 */
export function readProduct(root) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const author = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name;
  return {
    name: pkg.name,
    version: pkg.version,
    description: String(pkg.description ?? ''),
    licence: pkg.license,
    author: String(author ?? '').replace(/\s*<[^>]*>/, ''),
  };
}

/**
 * The native engine's crates as this machine's release build compiles them. Reads the build's
 * Cargo.lock without changing it, offline: build the engine first.
 * @param {string} root
 * @returns {{ side: Side; platform: string }}
 */
export function readCrates(root) {
  const manifest = join(root, ENGINE_MANIFEST);
  const host = /^host: (\S+)$/m.exec(execFileSync('rustc', ['-vV'], { encoding: 'utf8' }))?.[1];
  if (host === undefined) throw new Error('rustc -vV did not name the host platform.');
  const args = ['metadata', '--format-version', '1', '--locked', '--offline', '--filter-platform', host];
  const out = execFileSync('cargo', [...args, '--manifest-path', manifest], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  const lock = readFileSync(join(dirname(manifest), 'Cargo.lock'), 'utf8');
  return { side: crateSide(JSON.parse(out), cargoChecksums(lock)), platform: host };
}

/**
 * Both files of one edition, and what keeps them from shipping.
 * @param {string} root
 * @param {Edition} edition
 * @returns {{ files: Record<string, string>; problems: string[]; components: { npm: number; cargo: number; buildOnly: number } }}
 */
export function editionFiles(root, edition) {
  const product = readProduct(root);
  const npm = npmSide(JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')), root);
  const crates = edition === 'desktop' ? readCrates(root) : null;
  const sides = crates === null ? [npm] : [npm, crates.side];
  const bom = buildBom({ product, edition, sides, ...(crates === null ? {} : { platform: crates.platform }) });
  const licences = licencesText({ product, edition, sides, root });
  return {
    files: { [BOM_FILE]: bomText(bom), [LICENCES_FILE]: licences.text },
    problems: [...checkBom(bom), ...licences.missing],
    components: {
      npm: npm.parts.length,
      cargo: crates === null ? 0 : crates.side.parts.filter((p) => p.purl !== null && !p.buildOnly).length,
      buildOnly: crates === null ? 0 : crates.side.parts.filter((p) => p.buildOnly).length,
    },
  };
}

/**
 * @param {string[]} argv
 * @param {string} [root]
 * @returns {number} process exit code
 */
export function main(argv, root = DEFAULT_ROOT) {
  /** @param {string} flag */
  const at = (flag) => {
    const i = argv.indexOf(flag);
    return i < 0 ? undefined : argv[i + 1];
  };
  const edition = at('--edition');
  const out = at('--out');
  const known = new Set(['--edition', '--out', edition, out]);
  const unknown = argv.find((a) => !known.has(a));
  if (
    unknown !== undefined ||
    (out === undefined) !== (edition === undefined) ||
    !['lite', 'desktop', undefined].includes(edition)
  ) {
    console.error('usage: node scripts/sbom.mjs [--edition lite|desktop --out <folder>]');
    return 1;
  }
  const editions = /** @type {Edition[]} */ (edition === undefined ? ['lite', 'desktop'] : [edition]);
  let failed = false;
  for (const e of editions) {
    const made = editionFiles(root, e);
    if (made.problems.length > 0) {
      failed = true;
      console.error([`sbom: the ${e} edition's bill is incomplete:`, ...made.problems.map((p) => `  ${p}`)].join('\n'));
      continue;
    }
    if (out !== undefined) {
      mkdirSync(out, { recursive: true });
      for (const [name, text] of Object.entries(made.files)) writeFileSync(join(out, name), text);
    }
    const crates =
      e === 'desktop'
        ? ` and ${made.components.cargo} crates (and ${made.components.buildOnly} crates used only to build)`
        : '';
    const where = out === undefined ? '' : `, written to ${out}`;
    console.log(
      `sbom: ${e} edition, ${made.components.npm} packages${crates}, each with a licence, a checksum and its licence text${where}.`,
    );
  }
  return failed ? 1 : 0;
}

if (isEntryScript(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
