/**
 * Production extension spec loader (Cycle 3). Reads its own four variables; main.ts wires it (the
 * ops test pins the worker unit's variables to those main.ts reads). Never puts a variable's value in an error.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { computeExtensionId, computeTreeSha256, ExtensionError, verifyExtensionTree, type ExtensionSpec } from './spec.js';

const VARS = ['META_LISTER_EXTENSION_DIR', 'META_LISTER_EXTENSION_ID', 'META_LISTER_EXTENSION_VERSION', 'META_LISTER_EXTENSION_TREE_SHA256'] as const;

/** null when no extension variable is set (no extension, behaviour unchanged); throws EXTENSION_INVALID on partial or malformed config. */
export function loadExtensionSpecFromEnv(env: NodeJS.ProcessEnv = process.env): ExtensionSpec | null {
  const present = VARS.filter((v) => (env[v] ?? '') !== '');
  if (present.length === 0) return null;
  const missing = VARS.filter((v) => (env[v] ?? '') === '');
  if (missing.length > 0) throw new ExtensionError('EXTENSION_INVALID', `incomplete extension configuration, missing: ${missing.join(', ')}`);
  const dir = env['META_LISTER_EXTENSION_DIR']!;
  const id = env['META_LISTER_EXTENSION_ID']!;
  const version = env['META_LISTER_EXTENSION_VERSION']!;
  const sha = env['META_LISTER_EXTENSION_TREE_SHA256']!;
  if (!path.isAbsolute(dir) && !path.win32.isAbsolute(dir)) throw new ExtensionError('EXTENSION_INVALID', 'META_LISTER_EXTENSION_DIR must be an absolute path');
  if (!/^[a-p]{32}$/.test(id)) throw new ExtensionError('EXTENSION_INVALID', 'META_LISTER_EXTENSION_ID must be 32 characters a-p');
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new ExtensionError('EXTENSION_INVALID', 'META_LISTER_EXTENSION_TREE_SHA256 must be 64 lowercase hex characters');
  if (!/^\d+(\.\d+){0,3}$/.test(version)) throw new ExtensionError('EXTENSION_INVALID', 'META_LISTER_EXTENSION_VERSION is not a valid extension version');
  return { dir, expectedId: id, expectedVersion: version, treeSha256: sha };
}

/**
 * Fail-closed pre-launch check of a production spec: tree integrity (symlinks, writable entries, MV3, hash), the
 * manifest key must exist and derive the expected id, and the manifest version must equal the expected version.
 */
export async function verifyProductionExtension(spec: ExtensionSpec): Promise<void> {
  await verifyExtensionTree(spec); // EXTENSION_INVALID for a missing/odd directory, manifest or a tree-hash mismatch
  let manifest: { key?: unknown; version?: unknown };
  try {
    manifest = JSON.parse(await readFile(path.join(spec.dir, 'manifest.json'), 'utf8')) as { key?: unknown; version?: unknown };
  } catch {
    throw new ExtensionError('EXTENSION_INVALID', 'manifest.json could not be read');
  }
  if (typeof manifest.key !== 'string' || manifest.key === '') throw new ExtensionError('EXTENSION_INVALID', 'manifest has no key: the extension id would not be pinned');
  if (computeExtensionId(manifest.key) !== spec.expectedId) throw new ExtensionError('EXTENSION_NOT_LOADED', 'manifest key does not derive the expected extension id');
  if (manifest.version !== spec.expectedVersion) throw new ExtensionError('EXTENSION_VERSION_MISMATCH', 'manifest version differs from the expected version');
  if ((await computeTreeSha256(spec.dir)) !== spec.treeSha256) throw new ExtensionError('EXTENSION_INVALID', 'tree hash mismatch');
}
