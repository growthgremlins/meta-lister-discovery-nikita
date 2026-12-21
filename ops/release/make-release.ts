import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { MIGRATIONS } from '../../src/cloud/db/migrate.js';
import { ENVELOPE_VERSION, PROTOCOL_VERSION } from '../../src/shared/protocol.js';
import { findForbiddenImports, runtimeDependencies } from './dist-check.js';
import {
  blockProblems,
  checkBridgeTree,
  dropInBlock,
  EXTENSION_RELEASE_DIR,
  HEADED_DROPIN,
  headedDropInProblems,
  headedDropInText,
  pilotBlock,
  pilotListBlock,
  checkStoreUiTree,
  storeUiSourceProblems,
  writeKeyedStoreTree,
  type ReleaseBlocks,
} from './release-blocks.js';

/**
 * Builds the release tarball the G10 installs: a fresh `tsc -p tsconfig.build.json`, the dist import gate, then
 * exactly the files the host and the VM need. The box never needs GitHub access: the tarball is copied in and checked
 * with `sha256sum -c` against the .sha256 file written next to it. Dev PC only (needs devDependencies).
 *
 * Next to it go the cloud bundle cloudhost builds its image from (`git archive` of the same commit, the pilot-linux
 * scripts and the Dockerfile text they write) and `<name>.RELEASE.json`, which lists both artifacts' sha256, the
 * migration ids and the protocol versions. `cli.ts verify-release <RELEASE.json>` checks all of it before an install.
 */

/** What every release ships. */
export const RELEASE_CONTENTS = [
  'package.json',
  'package-lock.json',
  '.npmrc',
  'dist',
  'ops/lib',
  'ops/host',
  'ops/vm',
  'ops/tools',
  'scripts/measure-browser-memory.mjs',
  // The headed self-check install-worker.sh runs when the 10-headed.conf drop-in exists (rel-6; TestMarket is in dist).
  'scripts/measure-headed-browser.mjs',
  'scripts/lib/measure-ids.mjs',
  'scripts/lib/measure-watch.mjs',
  // The read-only preflights for the VM and the G10 host (docs/ops/PILOT_RELEASE.md). The release code stays behind.
  'ops/release/preflight-vm.sh',
  'ops/release/preflight-host.sh',
] as const;

/** TEST FIXTURES (the testmarket sign-in helper and its VM wrapper): shipped only with --with-test-fixtures. */
export const TEST_FIXTURE_CONTENTS = ['ops/testing'] as const;

/** Shipped only when present: box-side files other plans add (the pilot-cloud plan's script that trusts its CA). */
export const OPTIONAL_RELEASE_CONTENTS = ['scripts/pilot-vm-trust.sh'] as const;

/** What the cloud bundle carries next to the git archive: the scripts cloudhost runs, from the same commit. */
export const CLOUD_BUNDLE_CONTENTS = ['ops/pilot-linux', 'ops/release/preflight-cloudhost.sh'] as const;

/** What a release is built from. Only uncommitted changes here make a release dirty (dist is compiled fresh). */
export const RELEASE_INPUTS: readonly string[] = [
  'src',
  'tsconfig.json',
  'tsconfig.build.json',
  ...RELEASE_CONTENTS.filter((item) => item !== 'dist'),
  ...TEST_FIXTURE_CONTENTS,
  ...OPTIONAL_RELEASE_CONTENTS,
  ...CLOUD_BUNDLE_CONTENTS,
];

export interface ReleaseOptions {
  outDir: string;
  allowDirty: boolean;
  withTestFixtures: boolean;
  /** --headed: pin ops/vm/meta-lister-worker.service.d/10-headed.conf in RELEASE.json's headed block. */
  headed?: boolean;
  /** --extension <dir> with --extension-sha256 <sha>: ship this built bridge tree and pin it (it must be BRIDGE_PIN). */
  extensionDir?: string;
  extensionSha256?: string;
  /**
   * --extension-build store-ui (D35): --extension is then the built Market Lister Store 1.3.0 tree (STORE_UI_PIN's
   * source) and --extension-sha256 its tree sha256. The release ships a keyed copy (the bridge key, so the same id and
   * chrome.storage) and pins that copy. Absent means the bridge, exactly as before.
   */
  extensionBuild?: 'store-ui';
  /** --pilot-account <id>: render the 20-pilot-facebook.conf drop-in for this account (needs --headed and --extension). */
  pilotAccount?: string;
  /** --pilot-accounts <id,id[,id]> (pil-4b): the same drop-in for the 2-3 account pilot list. Never with --pilot-account. */
  pilotAccounts?: string;
}

export interface ReleaseResult {
  name: string;
  tarball: string;
  sha256File: string;
  sha256: string;
  gitSha: string;
  dirty: boolean;
  testFixtures: boolean;
  cloudBundle: string;
  cloudSha256File: string;
  cloudSha256: string;
  manifest: string;
}

export interface ArtifactRecord {
  file: string;
  sha256: string;
  bytes: number;
}

/** `<name>.RELEASE.json`, written next to both artifacts (it cannot sit inside an artifact whose hash it lists). */
export interface ReleaseManifest {
  format: 1;
  name: string;
  version: string;
  git_sha: string;
  dirty: boolean;
  test_fixtures: boolean;
  built_at: string;
  built_with_node: string;
  migrations: string[];
  protocol_version: number;
  envelope_version: number;
  /** Optional, versioned (rel-6): absent in a release made without --headed, --extension, --pilot-account or --pilot-accounts. */
  headed?: ReleaseBlocks['headed'];
  extension?: ReleaseBlocks['extension'];
  pilot?: ReleaseBlocks['pilot'];
  artifacts: { worker: ArtifactRecord; cloud: ArtifactRecord };
}

/**
 * `npm run release [-- --with-test-fixtures] [-- --allow-dirty] [-- --out <folder>] [-- --headed]
 * [-- --extension <built bridge dir> --extension-sha256 <sha> [-- --extension-build store-ui]] [-- --pilot-account <acc id> | -- --pilot-accounts <id,id[,id]>]`.
 * Unknown options throw.
 */
export function parseReleaseArgs(argv: string[], root: string): ReleaseOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      'allow-dirty': { type: 'boolean' },
      'with-test-fixtures': { type: 'boolean' },
      out: { type: 'string' },
      headed: { type: 'boolean' },
      extension: { type: 'string' },
      'extension-sha256': { type: 'string' },
      'extension-build': { type: 'string' },
      'pilot-account': { type: 'string' },
      'pilot-accounts': { type: 'string' },
    },
  });
  const build = values['extension-build'];
  if (build !== undefined && build !== 'store-ui') throw new Error(`--extension-build ${build}: the only build to name is store-ui (leave it out for the bridge)`);
  if (build !== undefined && values.extension === undefined) throw new Error('--extension-build store-ui needs --extension <built Store dir> and --extension-sha256');
  if ((values.extension === undefined) !== (values['extension-sha256'] === undefined)) {
    throw new Error('--extension <built bridge dir> and --extension-sha256 <its sha256> go together');
  }
  if (values['pilot-account'] !== undefined && (!values.headed || values.extension === undefined)) {
    throw new Error('--pilot-account needs --headed and --extension: the pilot runs the extension in the headed browser');
  }
  if (values['pilot-accounts'] !== undefined && values['pilot-account'] !== undefined) {
    throw new Error('give --pilot-account or --pilot-accounts, not both: the worker refuses to start with both settings');
  }
  if (values['pilot-accounts'] !== undefined && (!values.headed || values.extension === undefined)) {
    throw new Error('--pilot-accounts needs --headed and --extension: the pilot runs the extension in the headed browser');
  }
  return {
    outDir: path.resolve(root, values.out ?? path.join('.tmp', 'release')),
    allowDirty: values['allow-dirty'] ?? false,
    withTestFixtures: values['with-test-fixtures'] ?? false,
    ...(values.headed ? { headed: true } : {}),
    ...(values.extension !== undefined ? { extensionDir: path.resolve(root, values.extension), extensionSha256: values['extension-sha256'] } : {}),
    ...(build === 'store-ui' ? { extensionBuild: 'store-ui' as const } : {}),
    ...(values['pilot-account'] !== undefined ? { pilotAccount: values['pilot-account'] } : {}),
    ...(values['pilot-accounts'] !== undefined ? { pilotAccounts: values['pilot-accounts'] } : {}),
  };
}

/** The blocks a release pins, from its options: none without the flags, so RELEASE.json keeps its old format. */
export async function releaseBlocks(
  root: string,
  opts: Pick<ReleaseOptions, 'headed' | 'extensionDir' | 'extensionSha256' | 'extensionBuild' | 'pilotAccount' | 'pilotAccounts'>,
): Promise<ReleaseBlocks> {
  const blocks: ReleaseBlocks = {};
  if (opts.headed) {
    const text = headedDropInText(root);
    const problems = headedDropInProblems(text);
    if (problems.length > 0) throw new Error(`${HEADED_DROPIN} ${problems.join('; ')}`);
    blocks.headed = dropInBlock(HEADED_DROPIN, text);
  }
  if (opts.extensionDir !== undefined && opts.extensionBuild === 'store-ui') {
    blocks.extension = await keyedStoreBlock(opts.extensionDir, opts.extensionSha256);
  } else if (opts.extensionDir !== undefined) {
    const r = await checkBridgeTree(opts.extensionDir, opts.extensionSha256);
    if (!r.block) throw new Error(`the bridge build at ${opts.extensionDir} is refused:\n  ${r.problems.join('\n  ')}`);
    blocks.extension = r.block;
  }
  if (opts.pilotAccount !== undefined) {
    if (!blocks.extension || !blocks.headed) throw new Error('--pilot-account needs --headed and --extension');
    blocks.pilot = pilotBlock(opts.pilotAccount, blocks.extension);
  }
  if (opts.pilotAccounts !== undefined) {
    if (opts.pilotAccount !== undefined) throw new Error('give --pilot-account or --pilot-accounts, not both');
    if (!blocks.extension || !blocks.headed) throw new Error('--pilot-accounts needs --headed and --extension');
    blocks.pilot = pilotListBlock(opts.pilotAccounts, blocks.extension);
  }
  return blocks;
}

/**
 * Checks the Store source tree against STORE_UI_PIN, writes the keyed copy into `out` (a scratch dir when absent) and
 * checks that copy. Refuses on any problem, before anything is built.
 */
async function keyedStoreBlock(source: string, claimedSha: string | undefined, out?: string): Promise<NonNullable<ReleaseBlocks['extension']>> {
  const refuse = (problems: string[]): Error => new Error(`the Store build at ${source} is refused:\n  ${problems.join('\n  ')}`);
  const sourceProblems = await storeUiSourceProblems(source, claimedSha);
  if (sourceProblems.length > 0) throw refuse(sourceProblems);
  const scratch = out === undefined ? mkdtempSync(path.join(tmpdir(), 'meta-lister-store-')) : undefined;
  const dir = out ?? path.join(scratch!, 'extension');
  try {
    writeKeyedStoreTree(source, dir);
    const r = await checkStoreUiTree(dir);
    if (!r.block) throw refuse(r.problems.map((p) => `the keyed copy: ${p}`));
    return r.block;
  } finally {
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  }
}

/** The paths a release ships: TEST FIXTURES only when asked for; optional paths only when they exist. */
export function releaseItems(withTestFixtures: boolean): { required: string[]; optional: string[] } {
  return {
    required: [...RELEASE_CONTENTS, ...(withTestFixtures ? TEST_FIXTURE_CONTENTS : [])],
    optional: [...OPTIONAL_RELEASE_CONTENTS],
  };
}

/** Windows' own tar.exe (bsdtar) understands C:\ paths; Git Bash's GNU tar does not, so pick it explicitly. */
export function tarCommand(): string {
  return process.platform === 'win32' ? path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
}

function run(cmd: string, args: string[], cwd: string): string {
  try {
    return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    throw new Error(`${path.basename(cmd)} ${args.join(' ')} failed:\n${e.stdout ?? ''}${e.stderr ?? e.message ?? ''}`);
  }
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}

const sha256OfFile = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** bash and systemd fail on files with Windows line endings. */
function refuseCrlf(files: string[], base: string, where: string): void {
  for (const file of files) {
    if (/\.(sh|service|conf|template)$/.test(file) && readFileSync(file, 'utf8').includes('\r')) {
      throw new Error(`${path.relative(base, file)}${where} has Windows line endings`);
    }
  }
}

/**
 * Release inputs with uncommitted changes, new files included, as git prints them (forward slashes). Files outside
 * RELEASE_INPUTS (other sessions' plans, notes, evidence) never count.
 */
export function uncommittedReleaseInputs(root: string): string[] {
  return run('git', ['status', '--porcelain', '--untracked-files=all', '--', ...RELEASE_INPUTS], root)
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => line.slice(3));
}

/**
 * The lines `npm run release` prints: the worker tarball's four lines first (their order is relied on), then the cloud
 * bundle, its checksum file and its sha256, then RELEASE.json.
 */
export function releaseReport(r: ReleaseResult): string[] {
  const notes = [r.dirty ? 'built from uncommitted changes: test use only' : '', r.testFixtures ? 'includes TEST FIXTURES: for test boxes only' : ''].filter(Boolean);
  return [
    `release ${r.name}${notes.length > 0 ? `  (${notes.join('; ')})` : ''}`,
    `  ${r.tarball}`,
    `  ${r.sha256File}`,
    `  sha256 ${r.sha256}`,
    `  ${r.cloudBundle}`,
    `  ${r.cloudSha256File}`,
    `  sha256 ${r.cloudSha256}`,
    `  ${r.manifest}`,
  ];
}

/**
 * The Dockerfile text a pilot-linux script writes (its `cat >...Dockerfile <<'EOF'` heredoc). deploy.sh and
 * cloud-lib.sh (used by upgrade-cloud.sh) carry the same text; makeRelease refuses to build when they differ.
 */
export function cloudDockerfile(script: string): string {
  const m = /cat >\S*Dockerfile\S* <<'EOF'\n([\s\S]*?)\nEOF\n/.exec(script.replace(/\r\n/g, '\n'));
  if (!m) throw new Error('no Dockerfile heredoc in this script');
  return `${m[1]}\n`;
}

/**
 * The cloud bundle, from the committed tree at gitSha (never the working tree): `src-<sha7>/` is the `git archive`
 * upgrade-cloud.sh builds the image from, plus that commit's pilot-linux scripts, the cloudhost preflight, the
 * Dockerfile text and CLOUD_RELEASE.json. Returns the bundle's path.
 */
function makeCloudBundle(root: string, outDir: string, gitSha: string, version: string, dirty: boolean): string {
  const sha7 = gitSha.slice(0, 7);
  const name = `meta-lister-cloud-${version}-${sha7}${dirty ? '-dirty' : ''}`;
  const stage = path.join(outDir, `${name}.stage`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  // LF line endings whatever the dev PC's core.autocrlf says (.gitattributes asks for eol=lf).
  const archive = path.join(outDir, `${name}.git.tar`);
  run('git', ['-c', 'core.autocrlf=false', 'archive', '--format=tar', `--prefix=src-${sha7}/`, '-o', archive, gitSha], root);
  run(tarCommand(), ['-xf', archive, '-C', stage], root);
  rmSync(archive, { force: true });
  const src = path.join(stage, `src-${sha7}`);
  for (const item of CLOUD_BUNDLE_CONTENTS) {
    const from = path.join(src, item);
    if (!existsSync(from)) throw new Error(`missing from commit ${sha7}: ${item}`);
    mkdirSync(path.dirname(path.join(stage, item)), { recursive: true });
    cpSync(from, path.join(stage, item), { recursive: true });
  }
  refuseCrlf(filesUnder(stage), stage, ' in the cloud bundle');
  const dockerfile = cloudDockerfile(readFileSync(path.join(src, 'ops/pilot-linux/deploy.sh'), 'utf8'));
  if (cloudDockerfile(readFileSync(path.join(src, 'ops/pilot-linux/cloud-lib.sh'), 'utf8')) !== dockerfile) {
    throw new Error('deploy.sh and cloud-lib.sh write different Dockerfiles: make them equal first');
  }
  writeFileSync(path.join(stage, 'Dockerfile'), dockerfile);
  const info = {
    name,
    version,
    git_sha: gitSha,
    source_dir: `src-${sha7}`,
    image: `meta-lister-pilot:${sha7}`,
    dockerfile_sha256: createHash('sha256').update(dockerfile).digest('hex'),
    migrations: MIGRATIONS.map((m) => m.id),
    protocol_version: PROTOCOL_VERSION,
    envelope_version: ENVELOPE_VERSION,
  };
  writeFileSync(path.join(stage, 'CLOUD_RELEASE.json'), `${JSON.stringify(info, null, 2)}\n`);
  const bundle = path.join(outDir, `${name}.tar.gz`);
  rmSync(bundle, { force: true });
  run(tarCommand(), ['--format=ustar', '-czf', bundle, '-C', stage, '.'], root);
  rmSync(stage, { recursive: true, force: true });
  writeFileSync(`${bundle}.sha256`, `${sha256OfFile(bundle)}  ${name}.tar.gz\n`);
  return bundle;
}

/** One member of a tar.gz as text, or undefined when it is not there. */
function tarMember(file: string, member: string): string | undefined {
  try {
    return execFileSync(tarCommand(), ['-xzOf', file, `./${member}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
  } catch {
    return undefined;
  }
}

function parseJson<T>(raw: string | undefined): T | undefined {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

/**
 * Checks a release before it is copied anywhere: both artifacts' sha256 against RELEASE.json (and their .sha256
 * files), and that the cloud bundle and the worker tarball are the commit RELEASE.json names. Reads only.
 */
export async function verifyRelease(manifestPath: string): Promise<{ ok: boolean; lines: string[] }> {
  const lines: string[] = [];
  const pass = (msg: string) => lines.push(`PASS  ${msg}`);
  const fail = (msg: string) => lines.push(`FAIL  ${msg}`);
  const m = parseJson<ReleaseManifest>(existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : undefined);
  if (!m || m.format !== 1 || !m.artifacts?.worker || !m.artifacts?.cloud || !/^[0-9a-f]{40}$/.test(m.git_sha ?? '')) {
    fail(`${manifestPath} is missing or not a format 1 release manifest`);
    lines.push(`release NOT verified: ${manifestPath}`);
    return { ok: false, lines };
  }
  const dir = path.dirname(manifestPath);
  const intact = { worker: false, cloud: false };
  for (const kind of ['worker', 'cloud'] as const) {
    const a = m.artifacts[kind];
    const file = path.join(dir, a.file);
    if (!existsSync(file)) {
      fail(`${kind}: ${a.file} is missing`);
      continue;
    }
    const actual = sha256OfFile(file);
    if (actual !== a.sha256) {
      fail(`${kind}: ${a.file} has sha256 ${actual}, RELEASE.json says ${a.sha256} (${statSync(file).size} bytes, expected ${a.bytes})`);
      continue;
    }
    pass(`${kind}: ${a.file} sha256 ${actual}`);
    intact[kind] = true;
    const sumFile = `${file}.sha256`;
    if (existsSync(sumFile)) {
      const line = readFileSync(sumFile, 'utf8').trim();
      if (line === `${a.sha256}  ${a.file}`) pass(`${kind}: ${a.file}.sha256 agrees`);
      else fail(`${kind}: ${a.file}.sha256 says '${line}'`);
    }
  }
  if (intact.cloud) {
    const cloudFile = path.join(dir, m.artifacts.cloud.file);
    const info = parseJson<{ git_sha?: string; version?: string; source_dir?: string }>(tarMember(cloudFile, 'CLOUD_RELEASE.json'));
    if (!info) {
      fail('the cloud bundle has no readable CLOUD_RELEASE.json');
    } else {
      if (info.git_sha === m.git_sha) pass(`the cloud bundle is commit ${info.git_sha}`);
      else fail(`the cloud bundle is commit ${info.git_sha}, RELEASE.json says ${m.git_sha}`);
      if (info.version !== m.version) fail(`the cloud bundle is version ${info.version}, RELEASE.json says ${m.version}`);
      const sourceDir = info.source_dir ?? `src-${m.git_sha.slice(0, 7)}`;
      if (tarMember(cloudFile, `${sourceDir}/package.json`) === undefined) fail(`the cloud bundle has no ${sourceDir}/package.json`);
      if (tarMember(cloudFile, 'Dockerfile') === undefined) fail('the cloud bundle has no Dockerfile');
    }
  }
  if (intact.worker) {
    const workerFile = path.join(dir, m.artifacts.worker.file);
    const inner = parseJson<Partial<ReleaseManifest>>(tarMember(workerFile, 'RELEASE.json'));
    if (inner?.git_sha === m.git_sha) pass(`the worker tarball is commit ${inner.git_sha}`);
    else fail(`the worker tarball is commit ${inner?.git_sha ?? '(no RELEASE.json)'}, RELEASE.json says ${m.git_sha}`);
    // rel-6: every block present must match the worker tarball's files; a release without blocks is the old format.
    const scratch = mkdtempSync(path.join(tmpdir(), 'meta-lister-verify-'));
    try {
      let extensionDir: string | undefined;
      if (tarMember(workerFile, `${EXTENSION_RELEASE_DIR}/manifest.json`) !== undefined) {
        run(tarCommand(), ['-xzf', workerFile, '-C', scratch, `./${EXTENSION_RELEASE_DIR}`], dir);
        extensionDir = path.join(scratch, EXTENSION_RELEASE_DIR);
      }
      const blocks: ReleaseBlocks = {
        ...(m.headed ? { headed: m.headed } : {}),
        ...(m.extension ? { extension: m.extension } : {}),
        ...(m.pilot ? { pilot: m.pilot } : {}),
      };
      const r = await blockProblems(blocks, (file) => tarMember(workerFile, file), extensionDir);
      r.pass.forEach(pass);
      r.fail.forEach(fail);
      for (const key of ['headed', 'extension', 'pilot'] as const) {
        if (JSON.stringify(inner?.[key]) !== JSON.stringify(m[key])) fail(`${key}: the worker tarball's RELEASE.json disagrees with this one`);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  const ok = !lines.some((l) => l.startsWith('FAIL'));
  lines.push(ok ? `release verified: ${m.name}` : `release NOT verified: ${m.name}`);
  return { ok, lines };
}

export async function makeRelease(opts: { root: string } & ReleaseOptions): Promise<ReleaseResult> {
  const { root, outDir } = opts;
  const gitSha = run('git', ['rev-parse', 'HEAD'], root).trim();
  const changed = uncommittedReleaseInputs(root);
  const dirty = changed.length > 0;
  if (dirty && !opts.allowDirty) {
    throw new Error(`these release files have uncommitted changes: ${changed.join(', ')}. Commit them first (or pass --allow-dirty for a test build)`);
  }
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { name: string; version: string };
  const name = `${pkg.name}-${pkg.version}-${gitSha.slice(0, 7)}${dirty ? '-dirty' : ''}`;
  const blocks = await releaseBlocks(root, opts); // a wrong bridge build is refused before anything is built

  // 1. Fresh compile, so a file left over from a deleted source can never ship.
  rmSync(path.join(root, 'dist'), { recursive: true, force: true });
  run(process.execPath, [path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], root);
  const problems = findForbiddenImports(path.join(root, 'dist'), runtimeDependencies(path.join(root, 'package.json')));
  if (problems.length > 0) throw new Error(`dist/ would not run after npm ci --omit=dev:\n${problems.join('\n')}`);

  // 2. bash and systemd on the VM fail on files with Windows line endings.
  const optionalPresent = OPTIONAL_RELEASE_CONTENTS.map((item) => path.join(root, item)).filter((file) => existsSync(file));
  refuseCrlf([...filesUnder(path.join(root, 'ops')), ...optionalPresent], root, '');

  // 3. Stage exactly what the box needs.
  mkdirSync(outDir, { recursive: true });
  const stage = path.join(outDir, `${name}.stage`);
  rmSync(stage, { recursive: true, force: true });
  const items = releaseItems(opts.withTestFixtures);
  for (const item of [...items.required, ...items.optional]) {
    const from = path.join(root, item);
    if (!existsSync(from)) {
      if (items.optional.includes(item)) continue;
      throw new Error(`missing from the repo: ${item}`);
    }
    const to = path.join(stage, item);
    mkdirSync(path.dirname(to), { recursive: true });
    cpSync(from, to, { recursive: true });
  }
  if (blocks.extension && opts.extensionDir !== undefined && opts.extensionBuild === 'store-ui') {
    // The shipped tree is the keyed copy, re-checked where it lands: it must be the tree RELEASE.json pins.
    const staged = await keyedStoreBlock(opts.extensionDir, opts.extensionSha256, path.join(stage, EXTENSION_RELEASE_DIR));
    if (JSON.stringify(staged) !== JSON.stringify(blocks.extension)) throw new Error('the staged Store copy is not the tree RELEASE.json pins');
  } else if (blocks.extension && opts.extensionDir !== undefined) {
    cpSync(opts.extensionDir, path.join(stage, EXTENSION_RELEASE_DIR), { recursive: true });
  }
  if (blocks.pilot) writeFileSync(path.join(stage, blocks.pilot.file), blocks.pilot.text);
  const release = {
    name,
    version: pkg.version,
    git_sha: gitSha,
    dirty,
    test_fixtures: opts.withTestFixtures,
    built_at: new Date().toISOString(),
    built_with_node: process.version,
    migrations: MIGRATIONS.map((m) => m.id),
    protocol_version: PROTOCOL_VERSION,
    envelope_version: ENVELOPE_VERSION,
    ...blocks,
  };
  writeFileSync(path.join(stage, 'RELEASE.json'), `${JSON.stringify(release, null, 2)}\n`);

  // 4. Plain ustar tarball (no tar-specific extensions) and a checksum line in `sha256sum -c` format.
  const tarball = path.join(outDir, `${name}.tar.gz`);
  rmSync(tarball, { force: true });
  run(tarCommand(), ['--format=ustar', '-czf', tarball, '-C', stage, '.'], root);
  rmSync(stage, { recursive: true, force: true });
  const sha256 = sha256OfFile(tarball);
  const sha256File = `${tarball}.sha256`;
  writeFileSync(sha256File, `${sha256}  ${name}.tar.gz\n`);

  // 5. The cloud bundle from the same commit, then RELEASE.json naming both artifacts.
  const cloudBundle = makeCloudBundle(root, outDir, gitSha, pkg.version, dirty);
  const cloudSha256 = sha256OfFile(cloudBundle);
  const record = (file: string, hash: string): ArtifactRecord => ({ file: path.basename(file), sha256: hash, bytes: statSync(file).size });
  const body: ReleaseManifest = { format: 1, ...release, artifacts: { worker: record(tarball, sha256), cloud: record(cloudBundle, cloudSha256) } };
  const manifest = path.join(outDir, `${name}.RELEASE.json`);
  writeFileSync(manifest, `${JSON.stringify(body, null, 2)}\n`);
  return {
    name,
    tarball,
    sha256File,
    sha256,
    gitSha,
    dirty,
    testFixtures: opts.withTestFixtures,
    cloudBundle,
    cloudSha256File: `${cloudBundle}.sha256`,
    cloudSha256,
    manifest,
  };
}
