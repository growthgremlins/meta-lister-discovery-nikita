import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseReleaseArgs, releaseBlocks, tarCommand, verifyRelease } from '../ops/release/make-release.js';
import {
  blockProblems,
  BRIDGE_PIN,
  checkStoreUiTree,
  EXTENSION_BOX_DIR,
  EXTENSION_RELEASE_DIR,
  keyedStoreManifest,
  pilotBlock,
  pilotDropInText,
  STORE_UI_PIN,
  STORE_UI_PUBLIC_KEY,
  storeUiSourceProblems,
  writeKeyedStoreTree,
  type ExtensionBlock,
} from '../ops/release/release-blocks.js';
import { computeExtensionId, computeTreeSha256 } from '../src/worker/extension/spec.js';
import { MARKET_LISTER_BRIDGE_DIR, tightBridgeCopy } from './fixtures/extensions/market-lister-bridge-1.4.3-constants.js';
import { MARKET_LISTER_STORE_DIR, MARKET_LISTER_STORE_TREE_SHA256 } from './fixtures/extensions/market-lister-store-1.3.0-constants.js';
import { copyTreeWithModes } from './fixtures/extensions/tight-copy.js';
import { commitACopyWithoutARepository, type CommittedCopy } from './helpers/scratch-repo.js';

/**
 * D35: `--extension-build store-ui` ships a keyed copy of the ORIGINAL Market Lister Store 1.3.0 build (the bridge's
 * public key, so the same extension id and chrome.storage). Session 98's release conditions: no flag keeps the bridge
 * release byte-identical (golden 20-pilot drop-in), the drop-in keeps its file name, RELEASE.json pins one tree_sha256
 * line for install-worker.sh, and verify-release refuses an unknown build or a pin mismatch. STUB, testmarket only.
 */

const root = process.cwd();
/**
 * The owner pilot account on the G10 and the sha256 of the bridge drop-in deployed for it (session 98, c38c672).
 * DISCOVERY COPY: the vendored bridge bundle is redacted (its Supabase anon key), so its tree hash and this golden
 * were recomputed (deployed value 642d2600); see DISCOVERY_NOTES.md.
 */
const OWNER_PILOT_ACCOUNT = 'acc_0mwkl89ms093d921d22b2d237';
const DEPLOYED_BRIDGE_DROPIN_SHA256 = 'f5fe818a2b289d0a1994150b87fa7e70dd2224872e34e7d6bab85fb4d559e6ed';
const PILOT_ACCOUNT = 'acc_pilotstub01';
const PILOT_CONF = 'ops/vm/meta-lister-worker.service.d/20-pilot-facebook.conf';
// The line ops/vm/install-worker.sh's sed reads from RELEASE.json (`^ *"tree_sha256": *"<64 hex>"`); it must match one line.
const INSTALL_WORKER_TREE_LINE = /^ *"tree_sha256": *"([0-9a-f]{64})".*$/gm;

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const cleanup = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
const bridgeBlock: ExtensionBlock = { format: 1, ...BRIDGE_PIN, release_dir: EXTENSION_RELEASE_DIR, install_dir: EXTENSION_BOX_DIR };
const listFiles = (dir: string, rel = ''): string[] =>
  readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? listFiles(dir, path.posix.join(rel, d.name)) : [path.posix.join(rel, d.name)]));

/** Mode-tight (0755/0644) copies of the vendored builds: a umask 0002 checkout is group-writable and the tree check refuses it. */
let shared: string;
let source: string;
let bridge: string;

beforeAll(() => {
  shared = mkdtempSync(path.join(tmpdir(), 'meta-lister-store-ui-src-'));
  source = path.join(shared, 'market-lister-store-1.3.0');
  copyTreeWithModes(MARKET_LISTER_STORE_DIR, source);
  bridge = tightBridgeCopy(shared);
});

afterAll(() => {
  if (shared) cleanup(shared);
});

describe('store-ui release blocks (D35, pure functions)', () => {
  let parent: string;
  let keyed: string;

  beforeAll(() => {
    parent = mkdtempSync(path.join(tmpdir(), 'meta-lister-store-ui-'));
    keyed = path.join(parent, 'extension');
    writeKeyedStoreTree(source, keyed);
  });

  afterAll(() => {
    if (parent) cleanup(parent);
  });

  it('golden: with no build the 20-pilot drop-in for the owner account is the one deployed (sha256 642d2600; recomputed here)', () => {
    const text = pilotDropInText(OWNER_PILOT_ACCOUNT, bridgeBlock);
    expect(sha256(text)).toBe(DEPLOYED_BRIDGE_DROPIN_SHA256);
    expect(pilotBlock(OWNER_PILOT_ACCOUNT, bridgeBlock).sha256).toBe(DEPLOYED_BRIDGE_DROPIN_SHA256);
    expect(text).toContain('Environment=META_LISTER_FACEBOOK_VIA=extension\n');
    expect(text).not.toContain('store-ui');
  });

  it('the Store key is the bridge 1.4.3 manifest key: the same extension id, so chrome.storage carries over', () => {
    const bridgeManifest = JSON.parse(readFileSync(path.join(MARKET_LISTER_BRIDGE_DIR, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    expect(STORE_UI_PUBLIC_KEY === bridgeManifest['key']).toBe(true);
    expect(computeExtensionId(STORE_UI_PUBLIC_KEY)).toBe(BRIDGE_PIN.id);
    expect(STORE_UI_PIN.id).toBe(BRIDGE_PIN.id);
    expect(STORE_UI_PIN.source_tree_sha256).toBe(MARKET_LISTER_STORE_TREE_SHA256);
  });

  it('the vendored Store build is the pinned source, and a claimed sha256 must be its tree', async () => {
    expect(await storeUiSourceProblems(source, MARKET_LISTER_STORE_TREE_SHA256)).toEqual([]);
    expect(await storeUiSourceProblems(source, 'a'.repeat(64))).toEqual([`tree sha256 ${MARKET_LISTER_STORE_TREE_SHA256} is not the sha256 given with it (${'a'.repeat(64)})`]);
    // The bridge build is not a Store source.
    expect((await storeUiSourceProblems(bridge)).length).toBeGreaterThan(0);
  });

  it('the keyed copy differs from the Store build ONLY by the added "key" line of manifest.json', () => {
    const files = listFiles(source).sort();
    expect(files).toHaveLength(STORE_UI_PIN.files);
    expect(listFiles(keyed).sort()).toEqual(files);
    for (const f of files.filter((x) => x !== 'manifest.json')) expect(readFileSync(path.join(keyed, f)).equals(readFileSync(path.join(source, f))), f).toBe(true);
    const before = readFileSync(path.join(source, 'manifest.json'), 'utf8').split('\n');
    const after = readFileSync(path.join(keyed, 'manifest.json'), 'utf8').split('\n');
    expect(after).toHaveLength(before.length + 1);
    expect(after[2] === `  "key": ${JSON.stringify(STORE_UI_PUBLIC_KEY)},`).toBe(true);
    expect([...after.slice(0, 2), ...after.slice(3)]).toEqual(before);
    expect(readFileSync(path.join(keyed, 'manifest.json'), 'utf8')).toBe(keyedStoreManifest(readFileSync(path.join(source, 'manifest.json'), 'utf8')));
  });

  it('the keyed copy is the pinned tree, manifest and id, with explicit 0755/0644 modes', async () => {
    expect(await computeTreeSha256(keyed)).toBe(STORE_UI_PIN.tree_sha256);
    expect(sha256(readFileSync(path.join(keyed, 'manifest.json')))).toBe(STORE_UI_PIN.manifest_sha256);
    const r = await checkStoreUiTree(keyed);
    expect(r.problems).toEqual([]);
    expect(r.block).toEqual({ format: 1, ...STORE_UI_PIN, release_dir: EXTENSION_RELEASE_DIR, install_dir: EXTENSION_BOX_DIR });
    if (process.platform !== 'win32') {
      expect(statSync(keyed).mode & 0o777).toBe(0o755);
      for (const f of listFiles(keyed)) expect(statSync(path.join(keyed, f)).mode & 0o777, f).toBe(0o644);
    }
  });

  it('the unmodified Store build is not a release tree: no key, so another id', async () => {
    const r = await checkStoreUiTree(source);
    expect(r.block).toBeUndefined();
    expect(r.problems).toContain("manifest key is not the bridge build's public key");
    expect(r.problems).toContain('extension id (no key) is not the pinned hjioofifbjbeieneiaebbfglmjfahlio');
  });

  it('the store-ui pilot drop-in keeps the file name and differs only in VIA and the keyed tree', () => {
    const block = pilotBlock(PILOT_ACCOUNT, { format: 1, ...STORE_UI_PIN, release_dir: EXTENSION_RELEASE_DIR, install_dir: EXTENSION_BOX_DIR });
    expect(block.file).toBe(PILOT_CONF);
    expect(block.install_path).toBe('/etc/systemd/system/meta-lister-worker.service.d/20-pilot-facebook.conf');
    expect(block.text.split('\n').filter((l) => l !== '' && !l.startsWith('#'))).toEqual([
      '[Service]',
      'Environment=META_LISTER_FACEBOOK_VIA=store-ui',
      `Environment=META_LISTER_PILOT_FACEBOOK_ACCOUNT=${PILOT_ACCOUNT}`,
      `Environment=META_LISTER_EXTENSION_DIR=${EXTENSION_BOX_DIR}`,
      `Environment=META_LISTER_EXTENSION_ID=${BRIDGE_PIN.id}`,
      'Environment=META_LISTER_EXTENSION_VERSION=1.3.0',
      `Environment=META_LISTER_EXTENSION_TREE_SHA256=${STORE_UI_PIN.tree_sha256}`,
    ]);
    const bridgeLines = pilotDropInText(PILOT_ACCOUNT, bridgeBlock).split('\n');
    const storeLines = block.text.split('\n');
    expect(storeLines).toHaveLength(bridgeLines.length);
    const differ = storeLines.filter((l, i) => l !== bridgeLines[i]);
    expect(differ).toEqual(['Environment=META_LISTER_FACEBOOK_VIA=store-ui', 'Environment=META_LISTER_EXTENSION_VERSION=1.3.0', `Environment=META_LISTER_EXTENSION_TREE_SHA256=${STORE_UI_PIN.tree_sha256}`]);
  });

  it('verify refuses an unknown build, a Store pin mismatch and a bridge block that carries a Store source tree', async () => {
    const storeBlock: ExtensionBlock = { format: 1, ...STORE_UI_PIN, release_dir: EXTENSION_RELEASE_DIR, install_dir: EXTENSION_BOX_DIR };
    const none = () => undefined;
    const ok = await blockProblems({ extension: storeBlock }, none, keyed);
    expect(ok.fail).toEqual([]);
    expect(ok.pass).toEqual([`extension: store-ui DREIDAS/dreidas-market-lister@0d14a5c 1.3.0 id ${BRIDGE_PIN.id} tree sha256 ${STORE_UI_PIN.tree_sha256}`]);

    const unknown = await blockProblems({ extension: { ...storeBlock, build: 'bridge-x' as unknown as 'store-ui' } }, none, keyed);
    expect(unknown.fail).toContain('extension: unknown build "bridge-x" (absent for the bridge, or "store-ui")');
    expect(unknown.fail).toContain('extension: the tree is not checked against an unknown build');
    expect(unknown.pass).toEqual([]);

    const tree = await blockProblems({ extension: { ...storeBlock, tree_sha256: BRIDGE_PIN.tree_sha256 } }, none, keyed);
    expect(tree.fail).toContain(`extension: tree_sha256 ${BRIDGE_PIN.tree_sha256} is not the pinned ${STORE_UI_PIN.tree_sha256}`);
    expect(tree.fail).toContain(`extension: the tarball's tree is ${STORE_UI_PIN.tree_sha256}, RELEASE.json says ${BRIDGE_PIN.tree_sha256}`);

    const source = await blockProblems({ extension: { ...storeBlock, source_tree_sha256: 'b'.repeat(64) } }, none, keyed);
    expect(source.fail).toEqual([`extension: source_tree_sha256 ${'b'.repeat(64)} is not the pinned ${STORE_UI_PIN.source_tree_sha256}`]);

    const bridgeWithSource = await blockProblems({ extension: { ...bridgeBlock, source_tree_sha256: STORE_UI_PIN.source_tree_sha256 } }, none, bridge);
    expect(bridgeWithSource.fail).toEqual(['extension: a bridge block has no source_tree_sha256']);

    // A store-ui block over the bridge tree, and a bridge block over the keyed Store tree, both fail.
    expect((await blockProblems({ extension: storeBlock }, none, bridge)).fail.length).toBeGreaterThan(0);
    expect((await blockProblems({ extension: bridgeBlock }, none, keyed)).fail.length).toBeGreaterThan(0);
  });

  it('reads --extension-build store-ui and refuses any other build or the flag without --extension', () => {
    expect(parseReleaseArgs(['--headed', '--extension', 's', '--extension-sha256', 'x', '--extension-build', 'store-ui', '--pilot-account', PILOT_ACCOUNT], root)).toEqual({
      outDir: path.join(root, '.tmp', 'release'),
      allowDirty: false,
      withTestFixtures: false,
      headed: true,
      extensionDir: path.resolve(root, 's'),
      extensionSha256: 'x',
      extensionBuild: 'store-ui',
      pilotAccount: PILOT_ACCOUNT,
    });
    expect(() => parseReleaseArgs(['--extension', 's', '--extension-sha256', 'x', '--extension-build', 'bridge'], root)).toThrow('the only build to name is store-ui');
    expect(() => parseReleaseArgs(['--extension', 's', '--extension-sha256', 'x', '--extension-build', ''], root)).toThrow('the only build to name is store-ui');
    expect(() => parseReleaseArgs(['--extension-build', 'store-ui'], root)).toThrow('--extension-build store-ui needs --extension');
  });

  it('releaseBlocks builds the keyed block, and refuses a changed Store tree, a wrong sha256 or the bridge, before building anything', async () => {
    await expect(releaseBlocks(root, { extensionDir: source, extensionSha256: MARKET_LISTER_STORE_TREE_SHA256, extensionBuild: 'store-ui' })).resolves.toEqual({
      extension: { format: 1, ...STORE_UI_PIN, release_dir: EXTENSION_RELEASE_DIR, install_dir: EXTENSION_BOX_DIR },
    });
    await expect(releaseBlocks(root, { extensionDir: source, extensionSha256: 'a'.repeat(64), extensionBuild: 'store-ui' })).rejects.toThrow(`is not the sha256 given with it (${'a'.repeat(64)})`);
    await expect(releaseBlocks(root, { extensionDir: bridge, extensionSha256: MARKET_LISTER_STORE_TREE_SHA256, extensionBuild: 'store-ui' })).rejects.toThrow('is refused');
    const changedParent = mkdtempSync(path.join(tmpdir(), 'meta-lister-store-copy-'));
    const changed = path.join(changedParent, 'store');
    try {
      copyTreeWithModes(source, changed);
      writeFileSync(path.join(changed, 'extra.js'), '', { mode: 0o644 });
      await expect(releaseBlocks(root, { extensionDir: changed, extensionSha256: MARKET_LISTER_STORE_TREE_SHA256, extensionBuild: 'store-ui' })).rejects.toThrow('21 files, the pinned build has 20');
    } finally {
      cleanup(changedParent);
    }
  });
});

describe('a store-ui release end to end (D35, STUB, testmarket only)', () => {
  let out: string;
  let manifest: string;
  let worker: string;
  let copy: CommittedCopy | undefined;

  beforeAll(() => {
    // A `git archive` copy has no repository (issue #24): its files are committed to a scratch repository first.
    copy = commitACopyWithoutARepository(root, 'test/ops.release-store-ui.test.ts');
    out = mkdtempSync(path.join(tmpdir(), 'meta-lister-release-store-ui-'));
    const flags = ['--allow-dirty', '--headed', '--extension', source, '--extension-sha256', MARKET_LISTER_STORE_TREE_SHA256, '--extension-build', 'store-ui', '--pilot-account', OWNER_PILOT_ACCOUNT, '--out', out];
    const stdout = execFileSync(process.execPath, ['--import', 'tsx', 'ops/release/cli.ts', ...flags], { cwd: root, env: copy.env, encoding: 'utf8' });
    const lines = stdout.trim().split(/\r?\n/).map((line) => line.trim());
    [worker, manifest] = [lines[1] ?? '', lines[7] ?? ''];
  }, 300_000);

  afterAll(() => {
    if (out) cleanup(out);
    copy?.cleanup();
  });

  const member = (file: string) => execFileSync(tarCommand(), ['-xzOf', worker, `./${file}`], { encoding: 'utf8' });

  it('RELEASE.json pins the keyed Store copy, and verify-release passes it', async () => {
    const m = JSON.parse(readFileSync(manifest, 'utf8')) as Record<string, any>;
    expect(m['extension']).toEqual({ format: 1, ...STORE_UI_PIN, release_dir: EXTENSION_RELEASE_DIR, install_dir: EXTENSION_BOX_DIR });
    const inner = JSON.parse(member('RELEASE.json')) as Record<string, any>;
    for (const key of ['headed', 'extension', 'pilot']) expect(inner[key], key).toEqual(m[key]);
    const r = await verifyRelease(manifest);
    expect(r.lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.lines).toContain(`PASS  extension: store-ui DREIDAS/dreidas-market-lister@0d14a5c 1.3.0 id ${BRIDGE_PIN.id} tree sha256 ${STORE_UI_PIN.tree_sha256}`);
  });

  it("install-worker.sh's tree check: the tarball RELEASE.json has exactly one tree_sha256 line, and the drop-in pins the same tree", () => {
    const inner = member('RELEASE.json');
    const found = [...inner.matchAll(INSTALL_WORKER_TREE_LINE)].map((x) => x[1]);
    expect(found).toEqual([STORE_UI_PIN.tree_sha256]);
    const conf = member(PILOT_CONF);
    expect(conf).toContain(`Environment=META_LISTER_EXTENSION_TREE_SHA256=${STORE_UI_PIN.tree_sha256}\n`);
    expect(conf).toContain('Environment=META_LISTER_FACEBOOK_VIA=store-ui\n');
    expect(conf).toContain(`Environment=META_LISTER_PILOT_FACEBOOK_ACCOUNT=${OWNER_PILOT_ACCOUNT}\n`);
    expect(conf).not.toContain('ACTIVATION_URL');
  });

  it('the tarball ships the keyed copy: 20 files, the bridge id, the pinned manifest bytes', () => {
    const entries = execFileSync(tarCommand(), ['-tzf', worker], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      .split(/\r?\n/)
      .map((e) => e.replace(/^\.\//, ''))
      .filter((e) => e.startsWith(`${EXTENSION_RELEASE_DIR}/`) && !e.endsWith('/'));
    expect(entries).toHaveLength(STORE_UI_PIN.files);
    const shipped = member(`${EXTENSION_RELEASE_DIR}/manifest.json`);
    expect(sha256(shipped)).toBe(STORE_UI_PIN.manifest_sha256);
    expect(computeExtensionId((JSON.parse(shipped) as { key: string }).key)).toBe(BRIDGE_PIN.id);
  });
});
