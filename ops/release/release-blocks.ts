import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isSafeId } from '../../src/shared/ids.js';
import { computeExtensionId, computeTreeSha256 } from '../../src/worker/extension/spec.js';
import { copyTreeWithModes } from './tree-copy.js';

/**
 * The optional, versioned blocks of RELEASE.json (rel-6): the headed drop-in, the Facebook pilot drop-in and the pinned
 * extension bridge build. A release made without the flags carries none of them, so its RELEASE.json keeps the old
 * format byte for byte. docs/ops/HEADED_WORKER.md is the operator's view of the same files.
 */

/** Where the drop-ins live in the release (ops/vm ships whole) and on the box. */
export const DROPIN_RELEASE_DIR = 'ops/vm/meta-lister-worker.service.d';
export const DROPIN_BOX_DIR = '/etc/systemd/system/meta-lister-worker.service.d';
export const HEADED_DROPIN = '10-headed.conf';
export const PILOT_DROPIN = '20-pilot-facebook.conf';
/** The bridge tree's folder inside the worker tarball, and so on the box (the pilot drop-in names it). */
export const EXTENSION_RELEASE_DIR = 'extension';
export const EXTENSION_BOX_DIR = `/opt/meta-lister-platform/current/${EXTENSION_RELEASE_DIR}`;

/**
 * The ONLY bridge build a release may carry: Cycle 3's APPROVE of 2026-11-16 for v1.4.3, which replaces 1.4.2.
 * Vendored byte-exact at test/fixtures/extensions/market-lister-bridge-1.4.3 (CI run 43864237834).
 */
export const BRIDGE_PIN = {
  repo: 'DREIDAS/dreidas-market-lister',
  git_sha: '0c37f10c26d035b0133021011bfcd05f2b7538cc',
  id: 'hjioofifbjbeieneiaebbfglmjfahlio',
  version: '1.4.3',
  version_name: '1.4.3 bridge',
  tree_sha256: '016ff3c79806124ecd45f044467461276d28f451b428412e92aecf61a0f02f87',
  manifest_sha256: '8fa223e40c0dabddd64e8379204282cf3cd0a2a2d3c2c0ca420669ac9d17dba5',
  files: 14,
} as const;

export const BRIDGE_HOST_PERMISSIONS = [
  'https://example-project-ref.supabase.co/*',
  'https://www.facebook.com/marketplace/*',
  'https://www.facebook.com/login*',
  'https://www.facebook.com/checkpoint/*',
] as const;
export const BRIDGE_CONTENT_MATCHES = [
  'https://www.facebook.com/marketplace/create/*',
  'https://www.facebook.com/marketplace/you/selling*',
  'https://www.facebook.com/marketplace/item/*',
  'https://www.facebook.com/marketplace/inbox/*',
] as const;
const FORBIDDEN_MANIFEST_KEYS = ['externally_connectable', 'side_panel'] as const;
const FORBIDDEN_PERMISSIONS = ['alarms', 'notifications', 'tabs', 'scripting'] as const;

export interface DropInBlock {
  format: 1;
  /** Path inside the worker tarball. */
  file: string;
  /** Where the operator installs it (only with the owner's approval for that device). */
  install_path: string;
  text: string;
  sha256: string;
}
/** Exactly one of account_id (--pilot-account) and account_ids (--pilot-accounts, pil-4b). */
export interface PilotBlock extends DropInBlock {
  account_id?: string;
  /** pil-4b: the pilot list, 1 to MAX_PILOT_LIST different account ids in the order given. */
  account_ids?: string[];
}
export interface ExtensionBlock {
  format: 1;
  /**
   * Which build the release carries. Absent means the bridge (every release before D35 keeps its bytes); 'store-ui' is
   * the ORIGINAL Store build with the bridge's public key added (D35). Any other value is refused.
   */
  build?: 'store-ui';
  repo: string;
  git_sha: string;
  id: string;
  version: string;
  version_name: string;
  /** computeTreeSha256 of the extension directory the release ships (for store-ui: the keyed copy). */
  tree_sha256: string;
  manifest_sha256: string;
  files: number;
  /** store-ui only: computeTreeSha256 of the unmodified Store build the keyed copy was made from. */
  source_tree_sha256?: string;
  /** The tree's folder inside the worker tarball, and its path on the box. */
  release_dir: string;
  install_dir: string;
}
export interface ReleaseBlocks {
  headed?: DropInBlock;
  pilot?: PilotBlock;
  extension?: ExtensionBlock;
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** The base unit stays headless: this drop-in is the only switch (docs/ops/CYCLE2_OPS_HANDOFF.md item 1). */
export function headedDropInText(root: string): string {
  return readFileSync(path.join(root, DROPIN_RELEASE_DIR, HEADED_DROPIN), 'utf8');
}

/** Problems with a headed drop-in's text; an empty META_LISTER_HEADLESS= would exit 2 (BROWSER_MODE_CONFLICT). */
export function headedDropInProblems(text: string): string[] {
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'));
  const want = ['[Service]', 'Environment=META_LISTER_BROWSER_MODE=headed', 'Environment=META_LISTER_HEADLESS=false'];
  const problems = text.includes('\r') ? ['has Windows line endings'] : [];
  if (JSON.stringify(lines) !== JSON.stringify(want)) problems.push(`must be exactly ${want.join(' / ')} (found ${lines.join(' / ')})`);
  return problems;
}

/** The pilot drop-in for one account: applied only at an owner-approved W3, with the cloud's pil-3 gate set to the same id. */
export function pilotDropInText(accountId: string, ext: Pick<ExtensionBlock, 'build' | 'id' | 'version' | 'tree_sha256' | 'install_dir'>): string {
  // Same file name and lines for both builds; only the adapter differs (the bridge text stays byte-identical).
  const via = ext.build === 'store-ui' ? 'store-ui' : 'extension';
  return [
    '# Facebook pilot (rel-6). Install only at an owner-approved W3, with the cloud META_LISTER_PILOT_FACEBOOK_ACCOUNT set',
    '# to the same account id. Rollback: remove this file, systemctl daemon-reload, systemctl restart meta-lister-worker.',
    '[Service]',
    `Environment=META_LISTER_FACEBOOK_VIA=${via}`,
    `Environment=META_LISTER_PILOT_FACEBOOK_ACCOUNT=${accountId}`,
    `Environment=META_LISTER_EXTENSION_DIR=${ext.install_dir}`,
    `Environment=META_LISTER_EXTENSION_ID=${ext.id}`,
    `Environment=META_LISTER_EXTENSION_VERSION=${ext.version}`,
    `Environment=META_LISTER_EXTENSION_TREE_SHA256=${ext.tree_sha256}`,
    '',
  ].join('\n');
}

/** The most accounts a pilot list may name; the worker's and the cloud's limit too (pil-4a, pil-4b). */
export const MAX_PILOT_LIST = 3;

/**
 * The pilot drop-in for the 2-3 account pilot list (pil-4b): META_LISTER_PILOT_FACEBOOK_ACCOUNTS names the accounts and
 * the single setting is written empty, so the worker never sees both (it refuses to start if it does). The cloud must
 * run with the same list: `cli.ts pilot-accounts-check` compares the two (docs/ops/PILOT_RELEASE.md).
 */
export function pilotListDropInText(accountIds: readonly string[], ext: Pick<ExtensionBlock, 'build' | 'id' | 'version' | 'tree_sha256' | 'install_dir'>): string {
  const via = ext.build === 'store-ui' ? 'store-ui' : 'extension';
  return [
    '# Facebook pilot list (pil-4b). Install only at an owner-approved W3, with the cloud META_LISTER_PILOT_FACEBOOK_ACCOUNTS',
    '# set to the same accounts (check: cli.ts pilot-accounts-check). Rollback: remove this file, systemctl daemon-reload,',
    '# systemctl restart meta-lister-worker.',
    '[Service]',
    `Environment=META_LISTER_FACEBOOK_VIA=${via}`,
    'Environment=META_LISTER_PILOT_FACEBOOK_ACCOUNT=',
    `Environment=META_LISTER_PILOT_FACEBOOK_ACCOUNTS=${accountIds.join(',')}`,
    `Environment=META_LISTER_EXTENSION_DIR=${ext.install_dir}`,
    `Environment=META_LISTER_EXTENSION_ID=${ext.id}`,
    `Environment=META_LISTER_EXTENSION_VERSION=${ext.version}`,
    `Environment=META_LISTER_EXTENSION_TREE_SHA256=${ext.tree_sha256}`,
    '',
  ].join('\n');
}

/** True for a pilot list the worker accepts: 1 to MAX_PILOT_LIST different acc_ ids. */
export function isPilotList(ids: unknown): ids is string[] {
  return (
    Array.isArray(ids) &&
    ids.length >= 1 &&
    ids.length <= MAX_PILOT_LIST &&
    ids.every((id) => typeof id === 'string' && isSafeId(id) && id.startsWith('acc_')) &&
    new Set(ids).size === ids.length
  );
}

function countFiles(dir: string): number {
  return readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? countFiles(path.join(dir, e.name)) : 1), 0);
}

/** Problems with a bridge manifest against the facts Cycle 3 approved (the manifest sha256 pins them exactly as well). */
export function bridgeManifestProblems(manifest: Record<string, unknown>): string[] {
  const p: string[] = [];
  const same = (a: unknown, b: readonly string[]) => Array.isArray(a) && JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  if (manifest['manifest_version'] !== 3) p.push('manifest is not MV3');
  if (!same(manifest['permissions'], ['storage'])) p.push(`permissions must be exactly ["storage"] (found ${JSON.stringify(manifest['permissions'])})`);
  if (!same(manifest['host_permissions'], BRIDGE_HOST_PERMISSIONS)) p.push(`host_permissions differ from the approved four (found ${JSON.stringify(manifest['host_permissions'])})`);
  const scripts = manifest['content_scripts'];
  const cs = Array.isArray(scripts) && scripts.length === 1 ? (scripts[0] as Record<string, unknown>) : undefined;
  if (!cs) p.push('must have exactly one content script');
  else {
    if (!same(cs['matches'], BRIDGE_CONTENT_MATCHES)) p.push(`content script matches differ (found ${JSON.stringify(cs['matches'])})`);
    if (cs['all_frames'] === true) p.push('content script must run in the top frame only');
    if (cs['world'] !== undefined && cs['world'] !== 'ISOLATED') p.push('content script must run in the ISOLATED world');
  }
  const bg = manifest['background'] as Record<string, unknown> | undefined;
  if (!bg || typeof bg['service_worker'] !== 'string' || bg['type'] !== 'module') p.push('background must be a module service worker');
  if (manifest['action'] === undefined) p.push("manifest has no 'action'");
  for (const key of FORBIDDEN_MANIFEST_KEYS) if (manifest[key] !== undefined) p.push(`manifest must not declare ${key}`);
  const perms = [...((manifest['permissions'] as unknown[]) ?? []), ...((manifest['optional_permissions'] as unknown[]) ?? [])];
  for (const perm of FORBIDDEN_PERMISSIONS) if (perms.includes(perm)) p.push(`manifest must not request ${perm}`);
  return p;
}

/**
 * Checks a built bridge directory against the pin and returns its block, or the reasons it is refused. `claimedSha` is
 * the sha256 the operator was given with the artifact; it must equal both the tree's own and the pin's.
 */
export async function checkBridgeTree(dir: string, claimedSha?: string): Promise<{ block?: ExtensionBlock; problems: string[] }> {
  const problems: string[] = [];
  const manifestFile = path.join(dir, 'manifest.json');
  if (!existsSync(manifestFile)) return { problems: [`${dir} has no manifest.json`] };
  const raw = readFileSync(manifestFile);
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
  } catch {
    return { problems: ['manifest.json is not valid JSON'] };
  }
  let tree: string;
  try {
    tree = await computeTreeSha256(dir); // also refuses symlinks and group/other-writable entries
  } catch (err) {
    return { problems: [`the bridge tree is refused: ${(err as Error).message}`] };
  }
  const manifestSha = sha256(raw);
  const id = typeof manifest['key'] === 'string' ? computeExtensionId(manifest['key']) : '(no key)';
  const files = countFiles(dir);
  problems.push(...bridgeManifestProblems(manifest));
  if (tree !== BRIDGE_PIN.tree_sha256) problems.push(`tree sha256 ${tree} is not the pinned ${BRIDGE_PIN.tree_sha256}`);
  if (claimedSha !== undefined && claimedSha !== tree) problems.push(`tree sha256 ${tree} is not the sha256 given with it (${claimedSha})`);
  if (manifestSha !== BRIDGE_PIN.manifest_sha256) problems.push(`manifest.json sha256 ${manifestSha} is not the pinned ${BRIDGE_PIN.manifest_sha256}`);
  if (id !== BRIDGE_PIN.id) problems.push(`extension id ${id} is not the pinned ${BRIDGE_PIN.id}`);
  if (manifest['version'] !== BRIDGE_PIN.version) problems.push(`version ${String(manifest['version'])} is not the pinned ${BRIDGE_PIN.version}`);
  if (manifest['version_name'] !== BRIDGE_PIN.version_name) problems.push(`version_name ${String(manifest['version_name'])} is not the pinned '${BRIDGE_PIN.version_name}'`);
  if (files !== BRIDGE_PIN.files) problems.push(`${files} files, the pinned build has ${BRIDGE_PIN.files}`);
  if (problems.length > 0) return { problems };
  return {
    problems,
    block: {
      format: 1,
      repo: BRIDGE_PIN.repo,
      git_sha: BRIDGE_PIN.git_sha,
      id,
      version: BRIDGE_PIN.version,
      version_name: BRIDGE_PIN.version_name,
      tree_sha256: tree,
      manifest_sha256: manifestSha,
      files,
      release_dir: EXTENSION_RELEASE_DIR,
      install_dir: EXTENSION_BOX_DIR,
    },
  };
}

/**
 * The ORIGINAL Store build the G10 operator drives through its own side panel (owner decision D35): Market Lister 1.3.0,
 * the version live on the Chrome Web Store, built from DREIDAS/dreidas-market-lister 0d14a5c. The Store manifest has no
 * `key`, so the release ships a copy whose manifest carries the bridge build's public key: the same extension id as
 * the bridge, so its chrome.storage (activation, queue, settings) carries over in both directions on one profile.
 * Vendored byte-exact at test/fixtures/extensions/market-lister-store-1.3.0.
 */
/** The bridge 1.4.3 manifest's public key (id hjioofifbjbeieneiaebbfglmjfahlio). A public key: nothing signs with it here. */
export const STORE_UI_PUBLIC_KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAvm7jAuwISBz09R9iQ7BS1HXBVfz8Fffgy/auLvPTXRWeK65edm5bwfvIFIRP2M43QlYG1QrgNzF624IT2YEFUqcLkihBo/ji8wFtuSiCIBf6QmPr9hpEG+NOrpAFHLH24MrsfMO2N6zhIbHwOUpgQOjVwwLfP+1vHRpaem40OaaaBFM0kEL66dR1cWLv8sfoLjyMrtOFUhb61xzsERCbP8tf5SwmAToVMQhnR0zQi5ZeiuXPv4wnyR7UYI7BzNMQTDMtwE1u/oXw+xnDm8ns9gQ3qU8ykUYSOK9C6GSnBz1OfVhfy44kCL6adX45Vr0Q0BO8t6dmymOPHXYHLAtUkwIDAQAB';
export const STORE_UI_PIN = {
  build: 'store-ui',
  repo: 'DREIDAS/dreidas-market-lister',
  git_sha: '0d14a5c1dbcaf212c30db0a244e5192e839cb1db',
  id: 'hjioofifbjbeieneiaebbfglmjfahlio',
  version: '1.3.0',
  /** The Store manifest has no version_name; Chrome shows the version. */
  version_name: '1.3.0',
  tree_sha256: 'dd3b39d197e4e8639198902844cfe6db2d3c969e89658ff924da350236e99a18',
  manifest_sha256: '1e2407a3349cd1ec8dcd9a37831565736d25028ee871e8252281b3d90c65955b',
  files: 20,
  source_tree_sha256: 'f47d8f21c574deb40abcc9e817f295f60a02cb091c1622787593d26180cfc893',
} as const;
export const STORE_UI_PERMISSIONS = ['storage', 'scripting', 'sidePanel'] as const;
export const STORE_UI_HOST_PERMISSIONS = ['https://pictures.dealer.com/*', 'https://example-project-ref.supabase.co/*'] as const;
/** Dealer sites are granted one origin at a time from the side panel (the operator verifies only the dealer's origin). */
export const STORE_UI_OPTIONAL_HOST_PERMISSIONS = ['https://*/*'] as const;
export const STORE_UI_CONTENT_MATCHES = ['https://www.facebook.com/marketplace/create/*'] as const;
const STORE_UI_FORBIDDEN_PERMISSIONS = ['alarms', 'notifications', 'tabs', 'debugger', 'cookies', 'webRequest', 'management', 'nativeMessaging'] as const;

/** The keyed manifest bytes: `key` right after `manifest_version`, two-space JSON, final newline; nothing else changes. */
export function keyedStoreManifest(raw: string, key: string = STORE_UI_PUBLIC_KEY): string {
  const { manifest_version, ...rest } = JSON.parse(raw) as Record<string, unknown>;
  return `${JSON.stringify({ manifest_version, key, ...rest }, null, 2)}\n`;
}

/** Problems with a Store manifest against the 1.3.0 facts. `keyed`: the release copy (key must be the bridge's) or the unmodified build (no key). */
export function storeUiManifestProblems(manifest: Record<string, unknown>, keyed: boolean): string[] {
  const p: string[] = [];
  const same = (a: unknown, b: readonly string[]) => Array.isArray(a) && JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  if (manifest['manifest_version'] !== 3) p.push('manifest is not MV3');
  if (manifest['version'] !== STORE_UI_PIN.version) p.push(`version ${String(manifest['version'])} is not the pinned ${STORE_UI_PIN.version}`);
  if (manifest['version_name'] !== undefined) p.push('the Store manifest has no version_name');
  if (keyed && manifest['key'] !== STORE_UI_PUBLIC_KEY) p.push("manifest key is not the bridge build's public key");
  if (!keyed && manifest['key'] !== undefined) p.push('the unmodified Store build has no key');
  if (!same(manifest['permissions'], STORE_UI_PERMISSIONS)) p.push(`permissions must be exactly ${JSON.stringify(STORE_UI_PERMISSIONS)} (found ${JSON.stringify(manifest['permissions'])})`);
  if (!same(manifest['host_permissions'], STORE_UI_HOST_PERMISSIONS)) p.push(`host_permissions differ from the Store build's two (found ${JSON.stringify(manifest['host_permissions'])})`);
  if (!same(manifest['optional_host_permissions'], STORE_UI_OPTIONAL_HOST_PERMISSIONS)) p.push(`optional_host_permissions differ (found ${JSON.stringify(manifest['optional_host_permissions'])})`);
  if (manifest['optional_permissions'] !== undefined) p.push('manifest must not declare optional_permissions');
  if (manifest['externally_connectable'] !== undefined) p.push('manifest must not declare externally_connectable');
  const scripts = manifest['content_scripts'];
  const cs = Array.isArray(scripts) && scripts.length === 1 ? (scripts[0] as Record<string, unknown>) : undefined;
  if (!cs) p.push('must have exactly one content script');
  else {
    if (!same(cs['matches'], STORE_UI_CONTENT_MATCHES)) p.push(`content script matches differ (found ${JSON.stringify(cs['matches'])})`);
    if (cs['all_frames'] === true) p.push('content script must run in the top frame only');
    if (cs['world'] !== undefined && cs['world'] !== 'ISOLATED') p.push('content script must run in the ISOLATED world');
  }
  const bg = manifest['background'] as Record<string, unknown> | undefined;
  if (!bg || typeof bg['service_worker'] !== 'string' || bg['type'] !== 'module') p.push('background must be a module service worker');
  if (manifest['action'] === undefined) p.push("manifest has no 'action'");
  const panel = manifest['side_panel'] as Record<string, unknown> | undefined;
  if (panel?.['default_path'] !== 'src/panel/index.html') p.push('side_panel.default_path must be src/panel/index.html');
  const war = manifest['web_accessible_resources'];
  const warMatches = Array.isArray(war) ? war.flatMap((w) => ((w as Record<string, unknown>)['matches'] as unknown[]) ?? []) : [];
  if (warMatches.some((m) => m !== 'https://www.facebook.com/*')) p.push(`web_accessible_resources may match only https://www.facebook.com/* (found ${JSON.stringify(warMatches)})`);
  const perms = [...((manifest['permissions'] as unknown[]) ?? []), ...((manifest['optional_permissions'] as unknown[]) ?? [])];
  for (const perm of STORE_UI_FORBIDDEN_PERMISSIONS) if (perms.includes(perm)) p.push(`manifest must not request ${perm}`);
  return p;
}

async function readTree(dir: string): Promise<{ manifest: Record<string, unknown>; raw: Buffer; tree: string; files: number } | { problem: string }> {
  const manifestFile = path.join(dir, 'manifest.json');
  if (!existsSync(manifestFile)) return { problem: `${dir} has no manifest.json` };
  const raw = readFileSync(manifestFile);
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
  } catch {
    return { problem: 'manifest.json is not valid JSON' };
  }
  try {
    return { manifest, raw, tree: await computeTreeSha256(dir), files: countFiles(dir) }; // also refuses symlinks and group/other-writable entries
  } catch (err) {
    return { problem: `the extension tree is refused: ${(err as Error).message}` };
  }
}

/** Checks the unmodified Store build the release is made from; `claimedSha` must equal both its tree and the pin's source tree. */
export async function storeUiSourceProblems(dir: string, claimedSha?: string): Promise<string[]> {
  const t = await readTree(dir);
  if ('problem' in t) return [t.problem];
  const p = storeUiManifestProblems(t.manifest, false);
  if (t.tree !== STORE_UI_PIN.source_tree_sha256) p.push(`tree sha256 ${t.tree} is not the pinned Store build ${STORE_UI_PIN.source_tree_sha256}`);
  if (claimedSha !== undefined && claimedSha !== t.tree) p.push(`tree sha256 ${t.tree} is not the sha256 given with it (${claimedSha})`);
  if (t.files !== STORE_UI_PIN.files) p.push(`${t.files} files, the pinned build has ${STORE_UI_PIN.files}`);
  return p;
}

/** Writes the release's keyed copy of the Store build at `out` (must not exist): modes 0755/0644, only manifest.json changes. */
export function writeKeyedStoreTree(source: string, out: string): void {
  copyTreeWithModes(source, out);
  const manifest = path.join(out, 'manifest.json');
  writeFileSync(manifest, keyedStoreManifest(readFileSync(manifest, 'utf8')));
  chmodSync(manifest, 0o644);
}

/** Checks a keyed Store tree (the release's extension folder) against the pin and returns its block, or the reasons it is refused. */
export async function checkStoreUiTree(dir: string): Promise<{ block?: ExtensionBlock; problems: string[] }> {
  const t = await readTree(dir);
  if ('problem' in t) return { problems: [t.problem] };
  const problems = storeUiManifestProblems(t.manifest, true);
  const manifestSha = sha256(t.raw);
  const id = typeof t.manifest['key'] === 'string' ? computeExtensionId(t.manifest['key']) : '(no key)';
  if (t.tree !== STORE_UI_PIN.tree_sha256) problems.push(`tree sha256 ${t.tree} is not the pinned ${STORE_UI_PIN.tree_sha256}`);
  if (manifestSha !== STORE_UI_PIN.manifest_sha256) problems.push(`manifest.json sha256 ${manifestSha} is not the pinned ${STORE_UI_PIN.manifest_sha256}`);
  if (id !== STORE_UI_PIN.id) problems.push(`extension id ${id} is not the pinned ${STORE_UI_PIN.id}`);
  if (t.files !== STORE_UI_PIN.files) problems.push(`${t.files} files, the pinned build has ${STORE_UI_PIN.files}`);
  if (problems.length > 0) return { problems };
  return {
    problems,
    block: {
      format: 1,
      build: 'store-ui',
      repo: STORE_UI_PIN.repo,
      git_sha: STORE_UI_PIN.git_sha,
      id,
      version: STORE_UI_PIN.version,
      version_name: STORE_UI_PIN.version_name,
      tree_sha256: t.tree,
      manifest_sha256: manifestSha,
      files: t.files,
      source_tree_sha256: STORE_UI_PIN.source_tree_sha256,
      release_dir: EXTENSION_RELEASE_DIR,
      install_dir: EXTENSION_BOX_DIR,
    },
  };
}

export function dropInBlock(name: string, text: string): DropInBlock {
  return { format: 1, file: `${DROPIN_RELEASE_DIR}/${name}`, install_path: `${DROPIN_BOX_DIR}/${name}`, text, sha256: sha256(text) };
}

export function pilotBlock(accountId: string, ext: ExtensionBlock): PilotBlock {
  if (!isSafeId(accountId)) throw new Error(`--pilot-account must be one account id like acc_xxxx (got '${accountId}')`);
  return { ...dropInBlock(PILOT_DROPIN, pilotDropInText(accountId, ext)), account_id: accountId };
}

/** --pilot-accounts <id,id[,id]>: the pilot list's block (pil-4b). The value is split on commas, each part trimmed. */
export function pilotListBlock(raw: string | readonly string[], ext: ExtensionBlock): PilotBlock {
  const ids = typeof raw === 'string' ? raw.split(',').map((part) => part.trim()) : [...raw];
  if (!isPilotList(ids)) throw new Error(`--pilot-accounts must be 1 to ${MAX_PILOT_LIST} different account ids like acc_xxxx, separated by commas`);
  return { ...dropInBlock(PILOT_DROPIN, pilotListDropInText(ids, ext)), account_ids: ids };
}

/**
 * Checks RELEASE.json's blocks against the files present: `member` reads one file of the worker tarball (undefined
 * when absent) and `extensionDir` is the tarball's extension tree, extracted (undefined when it has none).
 */
export async function blockProblems(blocks: ReleaseBlocks, member: (file: string) => string | undefined, extensionDir: string | undefined): Promise<{ pass: string[]; fail: string[] }> {
  const pass: string[] = [];
  const fail: string[] = [];
  const dropIn = (kind: string, b: DropInBlock) => {
    const present = member(b.file);
    if (present === undefined) fail.push(`${kind}: the worker tarball has no ${b.file}`);
    else if (present !== b.text) fail.push(`${kind}: ${b.file} in the worker tarball differs from RELEASE.json's text`);
    else if (sha256(present) !== b.sha256) fail.push(`${kind}: ${b.file} has sha256 ${sha256(present)}, RELEASE.json says ${b.sha256}`);
    else pass.push(`${kind}: ${b.file} sha256 ${b.sha256}`);
  };
  if (blocks.headed) {
    if (blocks.headed.format !== 1) fail.push('headed: unknown block format');
    dropIn('headed', blocks.headed);
    for (const p of headedDropInProblems(blocks.headed.text)) fail.push(`headed: ${HEADED_DROPIN} ${p}`);
  }
  if (blocks.extension) {
    const e = blocks.extension;
    if (e.format !== 1) fail.push('extension: unknown block format');
    const build: unknown = e.build;
    const store = build === 'store-ui';
    if (build !== undefined && !store) fail.push(`extension: unknown build ${JSON.stringify(build)} (absent for the bridge, or "store-ui")`);
    const pin: Record<string, unknown> = store ? STORE_UI_PIN : BRIDGE_PIN;
    for (const key of ['repo', 'git_sha', 'id', 'version', 'version_name', 'tree_sha256', 'manifest_sha256', 'files'] as const) {
      if (e[key] !== pin[key]) fail.push(`extension: ${key} ${String(e[key])} is not the pinned ${String(pin[key])}`);
    }
    if (store && e.source_tree_sha256 !== STORE_UI_PIN.source_tree_sha256) fail.push(`extension: source_tree_sha256 ${String(e.source_tree_sha256)} is not the pinned ${STORE_UI_PIN.source_tree_sha256}`);
    if (!store && e.source_tree_sha256 !== undefined) fail.push('extension: a bridge block has no source_tree_sha256');
    if (e.release_dir !== EXTENSION_RELEASE_DIR || e.install_dir !== EXTENSION_BOX_DIR) fail.push(`extension: release_dir/install_dir must be ${EXTENSION_RELEASE_DIR} and ${EXTENSION_BOX_DIR}`);
    if (extensionDir === undefined) fail.push(`extension: the worker tarball has no ${e.release_dir}/ tree`);
    else if (build !== undefined && !store) fail.push('extension: the tree is not checked against an unknown build');
    else {
      const r = store ? await checkStoreUiTree(extensionDir) : await checkBridgeTree(extensionDir);
      for (const p of r.problems) fail.push(`extension: ${p}`);
      if (r.block && r.block.tree_sha256 !== e.tree_sha256) fail.push(`extension: the tarball's tree is ${r.block.tree_sha256}, RELEASE.json says ${e.tree_sha256}`);
      if (r.problems.length === 0) pass.push(`extension: ${store ? 'store-ui ' : ''}${e.repo}@${e.git_sha.slice(0, 7)} ${e.version} id ${e.id} tree sha256 ${e.tree_sha256}`);
    }
  } else if (extensionDir !== undefined) {
    fail.push('extension: the worker tarball carries an extension tree RELEASE.json does not pin');
  }
  if (blocks.pilot) {
    const pb = blocks.pilot;
    if (!blocks.extension || !blocks.headed) fail.push('pilot: a pilot block needs the headed and extension blocks');
    else if ((pb.account_id === undefined) === (pb.account_ids === undefined)) fail.push('pilot: the block must name account_id or account_ids, exactly one');
    else if (pb.account_ids !== undefined) {
      if (!isPilotList(pb.account_ids)) fail.push(`pilot: account_ids must be 1 to ${MAX_PILOT_LIST} different account ids`);
      else if (pb.text !== pilotListDropInText(pb.account_ids, blocks.extension)) fail.push(`pilot: ${PILOT_DROPIN} does not name accounts ${pb.account_ids.join(',')} and the pinned extension`);
    } else if (pb.text !== pilotDropInText(pb.account_id!, blocks.extension)) fail.push(`pilot: ${PILOT_DROPIN} does not name account ${pb.account_id} and the pinned extension`);
    dropIn('pilot', pb);
  }
  return { pass, fail };
}
