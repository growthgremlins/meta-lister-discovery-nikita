import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS } from '../src/cloud/db/migrate.js';
import { ENVELOPE_VERSION, PROTOCOL_VERSION } from '../src/shared/protocol.js';
import {
  cloudDockerfile,
  OPTIONAL_RELEASE_CONTENTS,
  parseReleaseArgs,
  RELEASE_CONTENTS,
  RELEASE_INPUTS,
  releaseItems,
  tarCommand,
  TEST_FIXTURE_CONTENTS,
  uncommittedReleaseInputs,
  releaseBlocks,
  verifyRelease,
} from '../ops/release/make-release.js';
import { pilotAccountsCheck } from '../ops/release/pilot-accounts-check.js';
import { blockProblems, BRIDGE_PIN, EXTENSION_BOX_DIR, pilotBlock, pilotDropInText, pilotListBlock, pilotListDropInText } from '../ops/release/release-blocks.js';
import { MARKET_LISTER_BRIDGE_DIR, MARKET_LISTER_BRIDGE_TREE_SHA256 } from './fixtures/extensions/market-lister-bridge-1.4.3-constants.js';
import { commitACopyWithoutARepository, type CommittedCopy } from './helpers/scratch-repo.js';

const root = process.cwd();
let out: string;
let printed: string[];
let name: string;
let tarball: string;
let sha256File: string;
let entries: string[];
let cloudBundle: string;
let cloudSha256File: string;
let manifestFile: string;
let cloudEntries: string[];

const listTar = (file: string) =>
  execFileSync(tarCommand(), ['-tzf', file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split(/\r?\n/)
    .map((entry) => entry.replace(/^\.\//, ''))
    .filter((entry) => entry !== '' && !entry.endsWith('/'));

/** The environment of every git call and release run on `root`. A real checkout uses its own repository. */
let gitEnv: NodeJS.ProcessEnv = process.env;
let copy: CommittedCopy | undefined;

beforeAll(() => {
  // A `git archive` copy has no repository (issue #24): its files are committed to a scratch repository first.
  copy = commitACopyWithoutARepository(root, 'test/ops.release.test.ts');
  gitEnv = copy.env;
  out = mkdtempSync(path.join(tmpdir(), 'meta-lister-release-'));
  // The real entry point, exactly as `npm run release -- --allow-dirty --with-test-fixtures --out <dir>` runs it.
  const stdout = execFileSync(process.execPath, ['--import', 'tsx', 'ops/release/cli.ts', '--allow-dirty', '--with-test-fixtures', '--out', out], { cwd: root, env: gitEnv, encoding: 'utf8' });
  printed = stdout.trim().split(/\r?\n/).map((line) => line.trim());
  name = /^release (\S+)/.exec(printed[0] ?? '')?.[1] ?? '';
  tarball = printed[1] ?? '';
  sha256File = printed[2] ?? '';
  entries = listTar(tarball);
  cloudBundle = printed[4] ?? '';
  cloudSha256File = printed[5] ?? '';
  manifestFile = printed[7] ?? '';
  cloudEntries = listTar(cloudBundle);
}, 300_000);

afterAll(() => {
  if (out) rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  copy?.cleanup();
});

const fromTarball = (member: string) => execFileSync(tarCommand(), ['-xzOf', tarball, `./${member}`], { encoding: 'utf8' });
const fromBundle = (member: string) => execFileSync(tarCommand(), ['-xzOf', cloudBundle, `./${member}`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
const sha256Of = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const headSha = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, env: gitEnv, encoding: 'utf8' }).trim();

describe('npm run release', () => {
  it('names the release after the package name, version and commit', () => {
    const sha = headSha();
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { name: string; version: string };
    expect(pkg.name).toBe('meta-lister-platform');
    expect(name).toBe(name.endsWith('-dirty') ? `${pkg.name}-${pkg.version}-${sha.slice(0, 7)}-dirty` : `${pkg.name}-${pkg.version}-${sha.slice(0, 7)}`);
    expect(path.basename(tarball)).toBe(`${name}.tar.gz`);
    expect(sha256File).toBe(`${tarball}.sha256`);
    expect(printed[3]).toMatch(/^sha256 [0-9a-f]{64}$/);
  });

  it('writes a checksum line that sha256sum -c accepts on the VM', () => {
    const actual = sha256Of(tarball);
    expect(readFileSync(sha256File, 'utf8')).toBe(`${actual}  ${name}.tar.gz\n`);
    expect(printed[3]).toBe(`sha256 ${actual}`);
  });

  it('contains everything the host and the VM need', () => {
    expect(RELEASE_CONTENTS).toContain('dist');
    for (const file of [
      'package.json',
      'package-lock.json',
      '.npmrc',
      'RELEASE.json',
      'dist/worker/main.js',
      'dist/cloud/main.js',
      'dist/cloud/migrations/0001_init.js',
      'dist/testmarket/main.js',
      'ops/lib/common.sh',
      'ops/host/setup-host.sh',
      'ops/host/record-host.sh',
      'ops/host/create-vm.sh',
      'ops/vm/cloud-init/user-data.template',
      'ops/vm/install-worker.sh',
      'ops/vm/meta-lister-worker.service',
      // The inventory agent's unit and its setup script (docs/ops/INVENTORY_BOX_COLLECTION.md).
      'ops/vm/meta-lister-inventory.service',
      'ops/vm/setup-inventory-agent.sh',
      'ops/vm/pair-worker.sh',
      'ops/vm/record-vm.sh',
      'ops/tools/meta-lister-admin.mjs',
      'scripts/measure-browser-memory.mjs',
    ]) {
      expect(entries, file).toContain(file);
    }
    for (const file of OPTIONAL_RELEASE_CONTENTS) {
      expect(entries.includes(file), `${file} ships exactly when the repo has it`).toBe(existsSync(path.join(root, file)));
    }
  });

  it('ships the TEST FIXTURES only in a build that asks for them, and says so', () => {
    expect(TEST_FIXTURE_CONTENTS).toEqual(['ops/testing']);
    expect(RELEASE_CONTENTS).not.toContain('ops/testing');
    expect(releaseItems(false).required).not.toContain('ops/testing');
    expect(releaseItems(true).required).toContain('ops/testing');
    // This build was made with --with-test-fixtures:
    expect(entries.filter((e) => e.startsWith('ops/testing/')).sort()).toEqual(['ops/testing/enroll-test-account.sh', 'ops/testing/enroll-testmarket-fixture.mjs']);
    expect(JSON.parse(fromTarball('RELEASE.json'))).toMatchObject({ test_fixtures: true });
    expect(printed[0]).toContain('includes TEST FIXTURES');
  });

  it('only uncommitted changes to files the release is built from make it dirty', () => {
    for (const input of ['src', 'tsconfig.json', 'tsconfig.build.json', 'package.json', 'package-lock.json', '.npmrc', 'ops/vm', 'ops/testing', 'ops/pilot-linux', 'ops/release/preflight-vm.sh']) {
      expect(RELEASE_INPUTS, input).toContain(input);
    }
    for (const other of ['dist', 'docs', 'test', '00_COMMAND_CENTER']) expect(RELEASE_INPUTS, other).not.toContain(other);
    // A scratch repository: other sessions' plan files and notes are listed by git but never make a release dirty.
    const repo = mkdtempSync(path.join(tmpdir(), 'meta-lister-release-git-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      for (const file of ['docs/superpowers/plans/another-sessions-plan.md', 'notes.txt', 'scripts/scratch.mjs', 'src/cloud/new.ts', 'ops/vm/new.sh', 'scripts/measure-browser-memory.mjs']) {
        mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        writeFileSync(path.join(repo, file), 'x\n');
      }
      expect(uncommittedReleaseInputs(repo).sort()).toEqual(['ops/vm/new.sh', 'scripts/measure-browser-memory.mjs', 'src/cloud/new.ts']);
    } finally {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it('reads its options and refuses unknown ones', () => {
    expect(parseReleaseArgs([], root)).toEqual({ outDir: path.join(root, '.tmp', 'release'), allowDirty: false, withTestFixtures: false });
    expect(parseReleaseArgs(['--allow-dirty', '--with-test-fixtures', '--out', 'elsewhere'], root)).toEqual({
      outDir: path.resolve(root, 'elsewhere'),
      allowDirty: true,
      withTestFixtures: true,
    });
    expect(() => parseReleaseArgs(['--allow-dirt'], root)).toThrow("Unknown option '--allow-dirt'");
  });

  it('leaves out sources, tests, installed packages, evidence and the release tooling itself', () => {
    const box = new Set(['ops/release/preflight-vm.sh', 'ops/release/preflight-host.sh']);
    const unwanted = entries.filter(
      (e) => /^(src|test|node_modules|evidence|00_COMMAND_CENTER|\.git|\.tmp)\//.test(e) || (e.startsWith('ops/release/') && !box.has(e)) || e.endsWith('.ts'),
    );
    expect(unwanted).toEqual([]);
    // The read-only preflights for the VM and the G10 host travel with the worker release; the release code does not.
    for (const file of box) expect(entries, file).toContain(file);
  });

  it('records the commit and keeps Unix line endings in the scripts', () => {
    const release = JSON.parse(fromTarball('RELEASE.json')) as Record<string, unknown>;
    expect(release).toMatchObject({ name, version: '0.1.0', git_sha: headSha(), dirty: name.endsWith('-dirty'), test_fixtures: true, built_with_node: process.version });
    expect(fromTarball('ops/vm/install-worker.sh').includes('\r')).toBe(false);
    expect(fromTarball('ops/vm/meta-lister-worker.service').includes('\r')).toBe(false);
    expect(fromTarball('ops/vm/meta-lister-inventory.service').includes('\r')).toBe(false);
    expect(fromTarball('ops/vm/setup-inventory-agent.sh').includes('\r')).toBe(false);
    expect(fromTarball('ops/release/preflight-vm.sh').includes('\r')).toBe(false);
  });
});

describe('the cloud bundle and RELEASE.json', () => {
  const sha7 = () => headSha().slice(0, 7);

  it('prints the cloud bundle, its checksum file and the release manifest after the worker lines', () => {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string };
    const suffix = name.endsWith('-dirty') ? '-dirty' : '';
    expect(path.basename(cloudBundle)).toBe(`meta-lister-cloud-${pkg.version}-${sha7()}${suffix}.tar.gz`);
    expect(path.dirname(cloudBundle)).toBe(path.dirname(tarball));
    expect(cloudSha256File).toBe(`${cloudBundle}.sha256`);
    expect(printed[6]).toBe(`sha256 ${sha256Of(cloudBundle)}`);
    expect(path.basename(manifestFile)).toBe(`${name}.RELEASE.json`);
    expect(readFileSync(cloudSha256File, 'utf8')).toBe(`${sha256Of(cloudBundle)}  ${path.basename(cloudBundle)}\n`);
  });

  it('RELEASE.json lists the version, the commit, the migrations, the protocol versions and both checksums', () => {
    const m = JSON.parse(readFileSync(manifestFile, 'utf8')) as Record<string, any>;
    expect(m).toMatchObject({
      name,
      version: '0.1.0',
      git_sha: headSha(),
      dirty: name.endsWith('-dirty'),
      test_fixtures: true,
      migrations: MIGRATIONS.map((x) => x.id),
      protocol_version: PROTOCOL_VERSION,
      envelope_version: ENVELOPE_VERSION,
    });
    expect(m['migrations']).toContain('0020_ghl');
    expect(m['artifacts']['worker']).toEqual({ file: path.basename(tarball), sha256: sha256Of(tarball), bytes: readFileSync(tarball).length });
    expect(m['artifacts']['cloud']).toEqual({ file: path.basename(cloudBundle), sha256: sha256Of(cloudBundle), bytes: readFileSync(cloudBundle).length });
    // The worker tarball's own RELEASE.json names the same migrations and protocol versions.
    expect(JSON.parse(fromTarball('RELEASE.json'))).toMatchObject({ migrations: MIGRATIONS.map((x) => x.id), protocol_version: PROTOCOL_VERSION, envelope_version: ENVELOPE_VERSION });
  });

  it('the cloud bundle holds the git archive the image is built from, ops/pilot-linux and the Dockerfile deploy.sh uses', () => {
    const s7 = sha7();
    const info = JSON.parse(fromBundle('CLOUD_RELEASE.json')) as Record<string, unknown>;
    expect(info).toMatchObject({ version: '0.1.0', git_sha: headSha(), image: `meta-lister-pilot:${s7}`, source_dir: `src-${s7}`, migrations: MIGRATIONS.map((x) => x.id) });
    for (const file of [
      'CLOUD_RELEASE.json',
      'Dockerfile',
      `src-${s7}/package.json`,
      `src-${s7}/package-lock.json`,
      `src-${s7}/src/cloud/main.ts`,
      `src-${s7}/src/cloud/migrations/0020_ghl.ts`,
      `src-${s7}/ops/pilot-linux/upgrade-cloud.sh`,
      'ops/pilot-linux/deploy.sh',
      'ops/pilot-linux/upgrade-cloud.sh',
      'ops/pilot-linux/rollback-cloud.sh',
      'ops/pilot-linux/cloud-lib.sh',
      'ops/release/preflight-cloudhost.sh',
    ]) {
      expect(cloudEntries, file).toContain(file);
    }
    // The git archive is the committed tree: no dist, no node_modules, no build output.
    expect(cloudEntries.filter((e) => /^src-[0-9a-f]{7}\/(dist|node_modules|\.tmp)\//.test(e))).toEqual([]);
    // Exactly the Dockerfile text deploy.sh and upgrade-cloud.sh write, read from the committed scripts.
    const dockerfile = fromBundle('Dockerfile');
    expect(dockerfile).toBe(cloudDockerfile(readFileSync(path.join(root, 'ops/pilot-linux/deploy.sh'), 'utf8')));
    expect(dockerfile).toBe(cloudDockerfile(readFileSync(path.join(root, 'ops/pilot-linux/cloud-lib.sh'), 'utf8')));
    expect(dockerfile).toContain('FROM node:22.17.1-bookworm-slim');
    expect(info['dockerfile_sha256']).toBe(createHash('sha256').update(dockerfile).digest('hex'));
    for (const script of ['ops/pilot-linux/upgrade-cloud.sh', `src-${s7}/ops/pilot-linux/deploy.sh`, 'ops/release/preflight-cloudhost.sh']) {
      expect(fromBundle(script).includes('\r'), script).toBe(false);
    }
  });

  it('cloudDockerfile refuses a script without the Dockerfile heredoc', () => {
    expect(() => cloudDockerfile('#!/usr/bin/env bash\necho no dockerfile here\n')).toThrow('no Dockerfile');
  });

  it('verify-release passes on the release as built', async () => {
    const r = await verifyRelease(manifestFile);
    expect(r.lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.lines.join('\n')).toContain(`the cloud bundle is commit ${headSha()}`);
  });

  /** A copy of the release in a scratch folder, so a test can change one byte without touching the real one. */
  function copyRelease(): { dir: string; manifest: string; worker: string; cloud: string } {
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-verify-'));
    for (const file of [tarball, sha256File, cloudBundle, cloudSha256File, manifestFile]) copyFileSync(file, path.join(dir, path.basename(file)));
    return { dir, manifest: path.join(dir, path.basename(manifestFile)), worker: path.join(dir, path.basename(tarball)), cloud: path.join(dir, path.basename(cloudBundle)) };
  }
  function flipOneByte(file: string): void {
    const bytes = readFileSync(file);
    const at = Math.floor(bytes.length / 2);
    bytes[at] = bytes[at]! ^ 0x01;
    writeFileSync(file, bytes);
  }
  const cleanup = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

  it('verify-release catches one changed byte in the worker tarball', async () => {
    const c = copyRelease();
    try {
      expect((await verifyRelease(c.manifest)).ok).toBe(true);
      flipOneByte(c.worker);
      const r = await verifyRelease(c.manifest);
      expect(r.ok).toBe(false);
      expect(r.lines.find((l) => l.startsWith('FAIL'))).toContain(path.basename(c.worker));
      expect(r.lines.some((l) => l.startsWith('FAIL') && l.includes(path.basename(c.cloud)))).toBe(false);
    } finally {
      cleanup(c.dir);
    }
  });

  it('verify-release catches one changed byte in the cloud bundle', async () => {
    const c = copyRelease();
    try {
      flipOneByte(c.cloud);
      const r = await verifyRelease(c.manifest);
      expect(r.ok).toBe(false);
      expect(r.lines.find((l) => l.startsWith('FAIL'))).toContain(path.basename(c.cloud));
    } finally {
      cleanup(c.dir);
    }
  });

  it('verify-release catches a cloud bundle from another commit than RELEASE.json names', async () => {
    const c = copyRelease();
    try {
      const m = JSON.parse(readFileSync(c.manifest, 'utf8')) as Record<string, unknown>;
      m['git_sha'] = 'f'.repeat(40);
      writeFileSync(c.manifest, `${JSON.stringify(m, null, 2)}\n`);
      const r = await verifyRelease(c.manifest);
      expect(r.ok).toBe(false);
      expect(r.lines).toContain(`FAIL  the cloud bundle is commit ${headSha()}, RELEASE.json says ${'f'.repeat(40)}`);
    } finally {
      cleanup(c.dir);
    }
  });

  it('verify-release catches a missing artifact and a .sha256 file that disagrees', async () => {
    const c = copyRelease();
    try {
      writeFileSync(`${c.cloud}.sha256`, `${'0'.repeat(64)}  ${path.basename(c.cloud)}\n`);
      rmSync(c.worker);
      const r = await verifyRelease(c.manifest);
      expect(r.ok).toBe(false);
      expect(r.lines.some((l) => l.startsWith('FAIL') && l.includes('missing') && l.includes(path.basename(c.worker)))).toBe(true);
      expect(r.lines.some((l) => l.startsWith('FAIL') && l.includes(`${path.basename(c.cloud)}.sha256`))).toBe(true);
    } finally {
      cleanup(c.dir);
    }
  });

  it('the verify-release command exits 0 on a good release, 1 on a changed one and 2 without a manifest', () => {
    const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'ops/release/cli.ts', 'verify-release', ...args], { cwd: root, encoding: 'utf8' });
    const good = run(manifestFile);
    expect(good.status, good.stderr).toBe(0);
    expect(good.stdout).toContain('release verified');
    const c = copyRelease();
    try {
      flipOneByte(c.cloud);
      const bad = run(c.manifest);
      expect(bad.status).toBe(1);
      expect(bad.stdout).toContain('release NOT verified');
    } finally {
      cleanup(c.dir);
    }
    expect(run().status).toBe(2);
  });
});

/** The release format before rel-6, key for key: a release made without the new flags must keep it exactly. */
const OLD_MANIFEST_KEYS = ['format', 'name', 'version', 'git_sha', 'dirty', 'test_fixtures', 'built_at', 'built_with_node', 'migrations', 'protocol_version', 'envelope_version', 'artifacts'];
const PILOT_ACCOUNT = 'acc_pilotstub01';
const HEADED_CONF = 'ops/vm/meta-lister-worker.service.d/10-headed.conf';
const PILOT_CONF = 'ops/vm/meta-lister-worker.service.d/20-pilot-facebook.conf';

describe('RELEASE.json headed, pilot and extension blocks (STUB, testmarket only)', () => {
  let bOut: string;
  let bTarball: string;
  let bSha256File: string;
  let bCloud: string;
  let bCloudSha256File: string;
  let bManifest: string;
  let bEntries: string[];

  beforeAll(() => {
    bOut = mkdtempSync(path.join(tmpdir(), 'meta-lister-release-blocks-'));
    // The vendored, byte-exact v1.4.3 bridge build stands in for the unzipped CI artifact (nothing is fetched or built).
    const flags = ['--allow-dirty', '--headed', '--extension', MARKET_LISTER_BRIDGE_DIR, '--extension-sha256', MARKET_LISTER_BRIDGE_TREE_SHA256, '--pilot-account', PILOT_ACCOUNT, '--out', bOut];
    const stdout = execFileSync(process.execPath, ['--import', 'tsx', 'ops/release/cli.ts', ...flags], { cwd: root, env: gitEnv, encoding: 'utf8' });
    const lines = stdout.trim().split(/\r?\n/).map((line) => line.trim());
    [bTarball, bSha256File, bCloud, bCloudSha256File, bManifest] = [lines[1] ?? '', lines[2] ?? '', lines[4] ?? '', lines[5] ?? '', lines[7] ?? ''];
    bEntries = listTar(bTarball);
  }, 300_000);

  afterAll(() => {
    if (bOut) rmSync(bOut, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const member = (file: string) => execFileSync(tarCommand(), ['-xzOf', bTarball, `./${file}`], { encoding: 'utf8' });
  const copyBlocksRelease = () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-verify-blocks-'));
    for (const file of [bTarball, bSha256File, bCloud, bCloudSha256File, bManifest]) copyFileSync(file, path.join(dir, path.basename(file)));
    return { dir, manifest: path.join(dir, path.basename(bManifest)), worker: path.join(dir, path.basename(bTarball)) };
  };
  const editManifest = (file: string, edit: (m: Record<string, any>) => void) => {
    const m = JSON.parse(readFileSync(file, 'utf8')) as Record<string, any>;
    edit(m);
    writeFileSync(file, `${JSON.stringify(m, null, 2)}\n`);
  };
  const fails = (r: { lines: string[] }) => r.lines.filter((l) => l.startsWith('FAIL'));
  const cleanup = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

  it('present: RELEASE.json pins the exact 10-headed.conf text and its sha256', () => {
    const text = readFileSync(path.join(root, HEADED_CONF), 'utf8');
    expect(text.split('\n').filter((l) => l !== '' && !l.startsWith('#'))).toEqual(['[Service]', 'Environment=META_LISTER_BROWSER_MODE=headed', 'Environment=META_LISTER_HEADLESS=false']);
    const m = JSON.parse(readFileSync(bManifest, 'utf8')) as Record<string, any>;
    expect(m['headed']).toEqual({
      format: 1,
      file: HEADED_CONF,
      install_path: '/etc/systemd/system/meta-lister-worker.service.d/10-headed.conf',
      text,
      sha256: createHash('sha256').update(text).digest('hex'),
    });
    expect(member(HEADED_CONF)).toBe(text);
  });

  it('present: the extension block names the pinned v1.4.3 bridge and the tarball carries exactly its 14 files', () => {
    const m = JSON.parse(readFileSync(bManifest, 'utf8')) as Record<string, any>;
    expect(m['extension']).toEqual({
      format: 1,
      repo: 'DREIDAS/dreidas-market-lister',
      git_sha: '0c37f10c26d035b0133021011bfcd05f2b7538cc',
      id: 'hjioofifbjbeieneiaebbfglmjfahlio',
      version: '1.4.3',
      version_name: '1.4.3 bridge',
      tree_sha256: '016ff3c79806124ecd45f044467461276d28f451b428412e92aecf61a0f02f87',
      manifest_sha256: '8fa223e40c0dabddd64e8379204282cf3cd0a2a2d3c2c0ca420669ac9d17dba5',
      files: 14,
      release_dir: 'extension',
      install_dir: EXTENSION_BOX_DIR,
    });
    expect(bEntries.filter((e) => e.startsWith('extension/'))).toHaveLength(14);
    expect(bEntries).toContain('extension/manifest.json');
    // Never the retired tree or manifest.
    expect(JSON.stringify(m)).not.toMatch(/7319d095|4df5cfb7/);
  });

  it('present: the pilot block is the 20-pilot-facebook.conf drop-in for one account and the pinned extension', () => {
    const m = JSON.parse(readFileSync(bManifest, 'utf8')) as Record<string, any>;
    const text = member(PILOT_CONF);
    expect(m['pilot']).toMatchObject({ format: 1, file: PILOT_CONF, install_path: '/etc/systemd/system/meta-lister-worker.service.d/20-pilot-facebook.conf', account_id: PILOT_ACCOUNT, text });
    expect(m['pilot']['sha256']).toBe(createHash('sha256').update(text).digest('hex'));
    expect(text.split('\n').filter((l) => l !== '' && !l.startsWith('#'))).toEqual([
      '[Service]',
      'Environment=META_LISTER_FACEBOOK_VIA=extension',
      `Environment=META_LISTER_PILOT_FACEBOOK_ACCOUNT=${PILOT_ACCOUNT}`,
      `Environment=META_LISTER_EXTENSION_DIR=${EXTENSION_BOX_DIR}`,
      `Environment=META_LISTER_EXTENSION_ID=${BRIDGE_PIN.id}`,
      `Environment=META_LISTER_EXTENSION_VERSION=${BRIDGE_PIN.version}`,
      `Environment=META_LISTER_EXTENSION_TREE_SHA256=${BRIDGE_PIN.tree_sha256}`,
    ]);
    expect(text.includes('\r')).toBe(false);
    // The repo never carries a pilot drop-in: it is rendered per release, for the account the owner approves.
    expect(existsSync(path.join(root, PILOT_CONF))).toBe(false);
  });

  it('present: the worker tarball RELEASE.json carries the same blocks and verify-release passes them', async () => {
    const m = JSON.parse(readFileSync(bManifest, 'utf8')) as Record<string, any>;
    const inner = JSON.parse(member('RELEASE.json')) as Record<string, any>;
    for (const key of ['headed', 'extension', 'pilot']) expect(inner[key], key).toEqual(m[key]);
    const r = await verifyRelease(bManifest);
    expect(fails(r)).toEqual([]);
    expect(r.ok).toBe(true);
    for (const kind of ['headed', 'extension', 'pilot']) expect(r.lines.some((l) => l.startsWith(`PASS  ${kind}:`)), kind).toBe(true);
  });

  it('absent: a release made without the flags keeps the old RELEASE.json format and ships no extension', () => {
    const m = JSON.parse(readFileSync(manifestFile, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(m)).toEqual(OLD_MANIFEST_KEYS);
    const inner = JSON.parse(fromTarball('RELEASE.json')) as Record<string, unknown>;
    expect(Object.keys(inner)).toEqual(OLD_MANIFEST_KEYS.filter((k) => k !== 'format' && k !== 'artifacts'));
    expect(entries.filter((e) => e.startsWith('extension/'))).toEqual([]);
    expect(entries).not.toContain(PILOT_CONF);
    // The headed drop-in ships inert in ops/vm: only installing it on one box switches that box to headed.
    expect(entries).toContain(HEADED_CONF);
  });

  it('mismatch: verify-release refuses a headed text that differs from the tarball', async () => {
    const c = copyBlocksRelease();
    try {
      editManifest(c.manifest, (m) => {
        m['headed']['text'] = m['headed']['text'].replace('META_LISTER_HEADLESS=false', 'META_LISTER_HEADLESS=');
      });
      const r = await verifyRelease(c.manifest);
      expect(r.ok).toBe(false);
      expect(fails(r).join('\n')).toContain(`headed: ${HEADED_CONF} in the worker tarball differs`);
      expect(fails(r).join('\n')).toContain('headed: 10-headed.conf must be exactly');
    } finally {
      cleanup(c.dir);
    }
  });

  it('mismatch: verify-release refuses an extension block that is not the pin, and a pilot block for another account', async () => {
    const c = copyBlocksRelease();
    try {
      editManifest(c.manifest, (m) => {
        m['extension']['tree_sha256'] = `7319d095${'0'.repeat(56)}`;
        m['pilot']['account_id'] = 'acc_someoneelse';
      });
      const r = await verifyRelease(c.manifest);
      expect(r.ok).toBe(false);
      const f = fails(r).join('\n');
      expect(f).toContain(`extension: tree_sha256 7319d095${'0'.repeat(56)} is not the pinned ${BRIDGE_PIN.tree_sha256}`);
      expect(f).toContain('pilot: 20-pilot-facebook.conf does not name account acc_someoneelse');
    } finally {
      cleanup(c.dir);
    }
  });

  it('mismatch: verify-release refuses an extension tree in the tarball that RELEASE.json does not pin', async () => {
    const c = copyBlocksRelease();
    try {
      editManifest(c.manifest, (m) => {
        delete m['extension'];
        delete m['pilot'];
      });
      const r = await verifyRelease(c.manifest);
      expect(r.ok).toBe(false);
      expect(fails(r)).toContain('FAIL  extension: the worker tarball carries an extension tree RELEASE.json does not pin');
    } finally {
      cleanup(c.dir);
    }
  });

  it('mismatch: verify-release refuses a changed extension tree even when the artifact checksums were redone', async () => {
    const c = copyBlocksRelease();
    const unpacked = mkdtempSync(path.join(tmpdir(), 'meta-lister-repack-'));
    try {
      execFileSync(tarCommand(), ['-xzf', c.worker, '-C', unpacked]);
      const js = path.join(unpacked, 'extension', 'service-worker-loader.js');
      writeFileSync(js, `${readFileSync(js, 'utf8')}// changed\n`);
      rmSync(c.worker);
      execFileSync(tarCommand(), ['--format=ustar', '-czf', c.worker, '-C', unpacked, '.']);
      const hash = sha256Of(c.worker);
      writeFileSync(`${c.worker}.sha256`, `${hash}  ${path.basename(c.worker)}\n`);
      editManifest(c.manifest, (m) => {
        m['artifacts']['worker'] = { file: path.basename(c.worker), sha256: hash, bytes: readFileSync(c.worker).length };
      });
      const r = await verifyRelease(c.manifest);
      expect(r.ok).toBe(false);
      expect(r.lines).toContain(`PASS  worker: ${path.basename(c.worker)} sha256 ${hash}`);
      expect(fails(r).join('\n')).toMatch(/extension: tree sha256 [0-9a-f]{64} is not the pinned 016ff3c7/);
    } finally {
      cleanup(c.dir);
      cleanup(unpacked);
    }
  });

  it("mismatch: the release refuses a changed bridge tree and a sha256 that is not the artifact's, before building anything", async () => {
    const changed = mkdtempSync(path.join(tmpdir(), 'meta-lister-bridge-copy-'));
    try {
      cpSync(MARKET_LISTER_BRIDGE_DIR, changed, { recursive: true });
      await expect(releaseBlocks(root, { extensionDir: changed, extensionSha256: MARKET_LISTER_BRIDGE_TREE_SHA256 })).resolves.toMatchObject({ extension: { tree_sha256: BRIDGE_PIN.tree_sha256 } });
      await expect(releaseBlocks(root, { extensionDir: changed, extensionSha256: 'a'.repeat(64) })).rejects.toThrow(`is not the sha256 given with it (${'a'.repeat(64)})`);
      writeFileSync(path.join(changed, 'icons', 'icon.svg'), '<svg/>');
      await expect(releaseBlocks(root, { extensionDir: changed, extensionSha256: MARKET_LISTER_BRIDGE_TREE_SHA256 })).rejects.toThrow('is not the pinned 016ff3c7');
      writeFileSync(path.join(changed, 'extra.js'), '');
      await expect(releaseBlocks(root, { extensionDir: changed, extensionSha256: MARKET_LISTER_BRIDGE_TREE_SHA256 })).rejects.toThrow('15 files, the pinned build has 14');
    } finally {
      cleanup(changed);
    }
  });

  it('reads the new flags and refuses half of a pair', () => {
    expect(parseReleaseArgs(['--headed', '--extension', 'b', '--extension-sha256', 'x', '--pilot-account', PILOT_ACCOUNT], root)).toEqual({
      outDir: path.join(root, '.tmp', 'release'),
      allowDirty: false,
      withTestFixtures: false,
      headed: true,
      extensionDir: path.resolve(root, 'b'),
      extensionSha256: 'x',
      pilotAccount: PILOT_ACCOUNT,
    });
    expect(() => parseReleaseArgs(['--extension', 'b'], root)).toThrow('go together');
    expect(() => parseReleaseArgs(['--extension-sha256', 'x'], root)).toThrow('go together');
    expect(() => parseReleaseArgs(['--pilot-account', PILOT_ACCOUNT, '--extension', 'b', '--extension-sha256', 'x'], root)).toThrow('needs --headed and --extension');
    const ext = { format: 1 as const, ...BRIDGE_PIN, release_dir: 'extension', install_dir: EXTENSION_BOX_DIR };
    expect(() => pilotBlock('acc pilot; rm -rf /', ext)).toThrow('--pilot-account must be one account id');
    expect(pilotBlock(PILOT_ACCOUNT, ext).text).toBe(pilotDropInText(PILOT_ACCOUNT, ext));
  });

  it('the release bundle carries the headed self-check and the scripts it imports', () => {
    for (const file of ['scripts/measure-headed-browser.mjs', 'scripts/lib/measure-ids.mjs', 'scripts/lib/measure-watch.mjs']) {
      expect(RELEASE_CONTENTS, file).toContain(file);
      expect(entries, file).toContain(file);
    }
    // Every relative import of the self-check ships with it (dist/ holds the compiled worker and TestMarket).
    const source = readFileSync(path.join(root, 'scripts/measure-headed-browser.mjs'), 'utf8');
    const imports = [...source.matchAll(/from '(\.[^']+)'/g)].map((x) => path.posix.join('scripts', x[1]!));
    expect(imports.length).toBeGreaterThan(0);
    for (const file of imports) expect(entries, file).toContain(file);
    expect(entries).toContain('dist/testmarket/server.js');
  });
});

describe('pil-4b: the pilot account list in the release and the cloud/worker check (STUB, testmarket only)', () => {
  const A = 'acc_pilotstub01';
  const B = 'acc_pilotstub02';
  const C = 'acc_pilotstub03';
  const D = 'acc_pilotstub04';
  const ext = { format: 1 as const, ...BRIDGE_PIN, release_dir: 'extension', install_dir: EXTENSION_BOX_DIR };
  const settings = (text: string) => text.split('\n').filter((l) => l !== '' && !l.startsWith('#'));

  it('reads --pilot-accounts, which needs --headed and --extension and never goes with --pilot-account', () => {
    expect(parseReleaseArgs(['--headed', '--extension', 'b', '--extension-sha256', 'x', '--pilot-accounts', `${A},${B}`], root)).toEqual({
      outDir: path.join(root, '.tmp', 'release'),
      allowDirty: false,
      withTestFixtures: false,
      headed: true,
      extensionDir: path.resolve(root, 'b'),
      extensionSha256: 'x',
      pilotAccounts: `${A},${B}`,
    });
    expect(() => parseReleaseArgs(['--extension', 'b', '--extension-sha256', 'x', '--pilot-accounts', A], root)).toThrow('--pilot-accounts needs --headed and --extension');
    expect(() => parseReleaseArgs(['--headed', '--extension', 'b', '--extension-sha256', 'x', '--pilot-account', A, '--pilot-accounts', `${A},${B}`], root)).toThrow(
      'give --pilot-account or --pilot-accounts, not both',
    );
  });

  it('the list drop-in names 2-3 accounts, writes the single setting empty and keeps the pinned extension', () => {
    for (const ids of [[A, B], [A, B, C]]) {
      const block = pilotListBlock(ids.join(' , '), ext);
      expect(block).toMatchObject({ format: 1, file: PILOT_CONF, install_path: '/etc/systemd/system/meta-lister-worker.service.d/20-pilot-facebook.conf', account_ids: ids });
      expect(block.account_id).toBeUndefined();
      expect(block.sha256).toBe(createHash('sha256').update(block.text).digest('hex'));
      expect(settings(block.text)).toEqual([
        '[Service]',
        'Environment=META_LISTER_FACEBOOK_VIA=extension',
        'Environment=META_LISTER_PILOT_FACEBOOK_ACCOUNT=',
        `Environment=META_LISTER_PILOT_FACEBOOK_ACCOUNTS=${ids.join(',')}`,
        `Environment=META_LISTER_EXTENSION_DIR=${EXTENSION_BOX_DIR}`,
        `Environment=META_LISTER_EXTENSION_ID=${BRIDGE_PIN.id}`,
        `Environment=META_LISTER_EXTENSION_VERSION=${BRIDGE_PIN.version}`,
        `Environment=META_LISTER_EXTENSION_TREE_SHA256=${BRIDGE_PIN.tree_sha256}`,
      ]);
      expect(block.text.includes('\r')).toBe(false);
    }
    expect(settings(pilotListDropInText([A, B], { ...ext, build: 'store-ui' }))[1]).toBe('Environment=META_LISTER_FACEBOOK_VIA=store-ui');
    for (const bad of ['', `${A},${A}`, `${A},${B},${C},${D}`, `${A},,${B}`, `${A},bob`, 'acc pilot; rm -rf /']) {
      expect(() => pilotListBlock(bad, ext), bad).toThrow('--pilot-accounts must be 1 to 3 different account ids');
    }
    // The single-account drop-in is unchanged.
    expect(settings(pilotBlock(A, ext).text)).toContain(`Environment=META_LISTER_PILOT_FACEBOOK_ACCOUNT=${A}`);
    expect(pilotBlock(A, ext).text).not.toContain('ACCOUNTS');
  });

  it('a release with --pilot-accounts carries the list and verify passes it; a tampered or doubled block fails', async () => {
    const blocks = await releaseBlocks(root, { headed: true, extensionDir: MARKET_LISTER_BRIDGE_DIR, extensionSha256: MARKET_LISTER_BRIDGE_TREE_SHA256, pilotAccounts: `${A}, ${B}` });
    expect(blocks.pilot?.account_ids).toEqual([A, B]);
    await expect(
      releaseBlocks(root, { headed: true, extensionDir: MARKET_LISTER_BRIDGE_DIR, extensionSha256: MARKET_LISTER_BRIDGE_TREE_SHA256, pilotAccount: A, pilotAccounts: `${A},${B}` }),
    ).rejects.toThrow('not both');
    const files = (b: typeof blocks) => (file: string) => (file === HEADED_CONF ? b.headed?.text : file === PILOT_CONF ? b.pilot?.text : undefined);
    const ok = await blockProblems(blocks, files(blocks), MARKET_LISTER_BRIDGE_DIR);
    expect(ok.fail).toEqual([]);
    expect(ok.pass.some((l) => l.startsWith(`pilot: ${PILOT_CONF}`))).toBe(true);

    const other = { ...blocks, pilot: { ...blocks.pilot!, account_ids: [A, C] } };
    expect((await blockProblems(other, files(other), MARKET_LISTER_BRIDGE_DIR)).fail).toContain(`pilot: 20-pilot-facebook.conf does not name accounts ${A},${C} and the pinned extension`);
    const both = { ...blocks, pilot: { ...blocks.pilot!, account_id: A } };
    expect((await blockProblems(both, files(both), MARKET_LISTER_BRIDGE_DIR)).fail).toContain('pilot: the block must name account_id or account_ids, exactly one');
    const tooMany = { ...blocks, pilot: { ...blocks.pilot!, account_ids: [A, B, C, D] } };
    expect((await blockProblems(tooMany, files(tooMany), MARKET_LISTER_BRIDGE_DIR)).fail).toContain('pilot: account_ids must be 1 to 3 different account ids');
  });

  describe('pilot-accounts-check: the cloud and worker lists must match', () => {
    const dropIn = pilotListDropInText([A, B], ext);
    const cloudSecretLine = 'META_LISTER_CLOUD_DB_PASSWORD=stub-not-a-secret-xyz';

    it('MATCH: the same accounts in any order, from the drop-in or from RELEASE.json', () => {
      const r = pilotAccountsCheck(dropIn, `${cloudSecretLine}\nMETA_LISTER_PILOT_FACEBOOK_ACCOUNTS=${B},${A}\n`);
      expect(r).toEqual({ ok: true, lines: [`MATCH: worker and cloud name the same 2 pilot account(s): ${A},${B}`] });
      const manifest = JSON.stringify({ format: 1, pilot: pilotListBlock([A, B], ext) });
      expect(pilotAccountsCheck(manifest, `META_LISTER_PILOT_FACEBOOK_ACCOUNTS="${A}, ${B}"`).ok).toBe(true);
      // The old single setting on both sides still matches.
      expect(pilotAccountsCheck(pilotDropInText(A, ext), `META_LISTER_PILOT_FACEBOOK_ACCOUNT=${A}`).ok).toBe(true);
    });

    it('MISMATCH: a missing, extra or different account, both settings on one side, or none', () => {
      const missing = pilotAccountsCheck(dropIn, `META_LISTER_PILOT_FACEBOOK_ACCOUNTS=${A}`);
      expect(missing.ok).toBe(false);
      expect(missing.lines).toEqual(['MISMATCH: the worker and the cloud pilot accounts differ', `only the worker names: ${B}`]);
      const different = pilotAccountsCheck(dropIn, `META_LISTER_PILOT_FACEBOOK_ACCOUNTS=${A},${C}`);
      expect(different.lines).toContain(`only the worker names: ${B}`);
      expect(different.lines).toContain(`only the cloud names: ${C}`);
      const single = pilotAccountsCheck(dropIn, `META_LISTER_PILOT_FACEBOOK_ACCOUNT=${A}`);
      expect(single.lines).toContain(`only the worker names: ${B}`);
      const both = pilotAccountsCheck(dropIn, `META_LISTER_PILOT_FACEBOOK_ACCOUNT=${A}\nMETA_LISTER_PILOT_FACEBOOK_ACCOUNTS=${A},${B}`);
      expect(both.ok).toBe(false);
      expect(both.lines.join('\n')).toContain('cloud: sets both META_LISTER_PILOT_FACEBOOK_ACCOUNT and META_LISTER_PILOT_FACEBOOK_ACCOUNTS');
      const none = pilotAccountsCheck(dropIn, `${cloudSecretLine}\n# META_LISTER_PILOT_FACEBOOK_ACCOUNTS=${A},${B}\n`);
      expect(none.ok).toBe(false);
      expect(none.lines.join('\n')).toContain('cloud: names no pilot account');
      expect(pilotAccountsCheck(dropIn, `META_LISTER_PILOT_FACEBOOK_ACCOUNTS=${A},${A}`).lines.join('\n')).toContain('cloud: META_LISTER_PILOT_FACEBOOK_ACCOUNTS is not 1 to 3');
      expect(pilotAccountsCheck('{"format":1}', `META_LISTER_PILOT_FACEBOOK_ACCOUNTS=${A},${B}`).lines).toContain('worker: RELEASE.json has no pilot block');
      // Other lines are never echoed, whatever the outcome.
      for (const r of [missing, different, single, both, none]) expect(r.lines.join('\n')).not.toContain('stub-not-a-secret-xyz');
    });

    it('the cli subcommand exits 0 on MATCH, 1 on MISMATCH and 2 on usage', () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-pilot-check-'));
      try {
        const worker = path.join(dir, '20-pilot-facebook.conf');
        const cloudOk = path.join(dir, 'pilot-cloud.txt');
        const cloudBad = path.join(dir, 'pilot-cloud-bad.txt');
        writeFileSync(worker, dropIn);
        writeFileSync(cloudOk, `${cloudSecretLine}\nMETA_LISTER_PILOT_FACEBOOK_ACCOUNTS=${A},${B}\n`);
        writeFileSync(cloudBad, `${cloudSecretLine}\nMETA_LISTER_PILOT_FACEBOOK_ACCOUNTS=${A}\n`);
        const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'ops/release/cli.ts', 'pilot-accounts-check', ...args], { cwd: root, encoding: 'utf8' });
        const match = run(worker, cloudOk);
        expect(match.status).toBe(0);
        expect(match.stdout).toContain('MATCH: worker and cloud name the same 2 pilot account(s)');
        const mismatch = run(worker, cloudBad);
        expect(mismatch.status).toBe(1);
        expect(mismatch.stdout).toContain(`only the worker names: ${B}`);
        expect(`${match.stdout}${mismatch.stdout}${mismatch.stderr}`).not.toContain('stub-not-a-secret-xyz');
        expect(run(worker).status).toBe(2);
        expect(run(worker, path.join(dir, 'absent.txt')).status).toBe(2);
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    });
  });
});
