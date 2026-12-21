/**
 * Cycle 2 MV3 extension contract (spec §5, ADR-07).
 *
 * The types and `extensionLaunchArgs` are final. The browser supervisor calls `verifyExtensionTree` before launch and
 * `validateLoadedExtension` after it whenever `BrowserSupervisorOptions.extension` is set; `main.ts` never sets it in
 * Cycle 2.
 */
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { BrowserContext, Worker } from 'playwright';

export interface ExtensionSpec {
  dir: string;
  expectedId: string;
  expectedVersion: string;
  treeSha256: string;
  serviceWorkerTimeoutMs?: number;
}

export type ExtensionErrorCode =
  | 'EXTENSION_INVALID'
  | 'EXTENSION_NOT_LOADED'
  | 'EXTENSION_VERSION_MISMATCH'
  | 'SW_RESTARTED'
  | 'BRIDGE_TIMEOUT'
  | 'UNSUPPORTED';

export class ExtensionError extends Error {
  constructor(readonly code: ExtensionErrorCode, message?: string) {
    super(message ? `${code}: ${message}` : code);
    this.name = 'ExtensionError';
  }
}

/** The minimum launch arguments for one pinned, pre-verified unpacked extension directory. */
export function extensionLaunchArgs(spec: ExtensionSpec): string[] {
  return [`--disable-extensions-except=${spec.dir}`, `--load-extension=${spec.dir}`];
}

/** Chrome's extension ID: SHA-256 of the DER public key, first 32 hex characters, each of 0-f mapped to a-p. */
export function computeExtensionId(publicKeyBase64: string): string {
  const der = Buffer.from(publicKeyBase64, 'base64');
  const hex = createHash('sha256').update(der).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + Number.parseInt(c, 16))).join('');
}

interface TreeEntry {
  rel: string;
  abs: string;
}

/**
 * Walks the tree with `lstat` (never following links). Throws `EXTENSION_INVALID` for a symlink, for anything that is
 * neither a regular file nor a directory, and (POSIX only: Windows modes carry no permission meaning) for an entry
 * writable by group or others. Returns regular files only.
 */
async function walkTree(root: string): Promise<TreeEntry[]> {
  const posix = process.platform !== 'win32';
  const files: TreeEntry[] = [];
  const visit = async (abs: string, rel: string): Promise<void> => {
    const st = await lstat(abs);
    if (st.isSymbolicLink()) throw new ExtensionError('EXTENSION_INVALID', `symlink in extension tree: ${rel || '.'}`);
    if (posix && (st.mode & 0o022) !== 0) {
      throw new ExtensionError('EXTENSION_INVALID', `entry writable by group or others: ${rel || '.'}`);
    }
    if (st.isDirectory()) {
      for (const name of await readdir(abs)) await visit(path.join(abs, name), rel ? `${rel}/${name}` : name);
      return;
    }
    if (!st.isFile()) throw new ExtensionError('EXTENSION_INVALID', `not a regular file: ${rel}`);
    files.push({ rel, abs });
  };
  await visit(root, '');
  return files;
}

/**
 * SHA-256 over every regular file under `dir`, sorted by relative path (POSIX separators, plain code-unit order). For
 * each file the hash absorbs `<relpath> NUL <decimal byte length> NUL <bytes> NUL`. Hidden files are included. Empty
 * directories, file modes and timestamps are not covered (modes are checked separately by `verifyExtensionTree`).
 */
export async function computeTreeSha256(dir: string): Promise<string> {
  const files = (await walkTree(dir)).sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const h = createHash('sha256');
  for (const f of files) {
    const bytes = await readFile(f.abs);
    h.update(f.rel, 'utf8').update('\0').update(String(bytes.length)).update('\0').update(bytes).update('\0');
  }
  return h.digest('hex');
}

/**
 * Pre-launch integrity check, run as close to launch as possible. Throws `ExtensionError('EXTENSION_INVALID')` on a
 * tree-hash mismatch, a symlink, an entry writable by group or others, or a missing or non-MV3 manifest.
 */
export async function verifyExtensionTree(spec: ExtensionSpec): Promise<void> {
  let rootStat;
  try {
    rootStat = await lstat(spec.dir);
  } catch {
    throw new ExtensionError('EXTENSION_INVALID', 'extension directory is missing');
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new ExtensionError('EXTENSION_INVALID', 'extension directory is not a real directory');
  }
  let manifestRaw: string;
  try {
    manifestRaw = await readFile(path.join(spec.dir, 'manifest.json'), 'utf8');
  } catch {
    throw new ExtensionError('EXTENSION_INVALID', 'manifest.json is missing');
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestRaw);
  } catch {
    throw new ExtensionError('EXTENSION_INVALID', 'manifest.json is not valid JSON');
  }
  if (typeof manifest !== 'object' || manifest === null || (manifest as { manifest_version?: unknown }).manifest_version !== 3) {
    throw new ExtensionError('EXTENSION_INVALID', 'manifest is not Manifest V3');
  }
  let actual: string;
  try {
    actual = await computeTreeSha256(spec.dir); // also rejects symlinks and group/other-writable entries
  } catch (err) {
    if (err instanceof ExtensionError) throw err;
    throw new ExtensionError('EXTENSION_INVALID', 'extension tree could not be read');
  }
  if (actual !== spec.treeSha256) throw new ExtensionError('EXTENSION_INVALID', 'tree hash mismatch');
}

export const extensionHost = (url: string): string | null => {
  try {
    const u = new URL(url);
    return u.protocol === 'chrome-extension:' ? u.host : null;
  } catch {
    return null;
  }
};

/**
 * Post-launch validation: waits up to `serviceWorkerTimeoutMs` (default 10 s) for the service worker, checks that its
 * URL host equals `expectedId` and that `chrome.runtime.getManifest().version` equals `expectedVersion`. Returns the
 * worker. Throws `EXTENSION_NOT_LOADED` or `EXTENSION_VERSION_MISMATCH`; the caller closes the browser and fails closed.
 *
 * The version query is bounded (the remaining budget, at least 2 s): a stopped service worker can linger in
 * `context.serviceWorkers()` and its `evaluate` never settles. If the query times out or fails and `opts.wake` is given,
 * it is called once, the worker is looked up again (a fresh one is preferred) and queried again, still bounded. There is
 * no further retry: a second failure throws `EXTENSION_NOT_LOADED`.
 */
export interface ValidateLoadedExtensionOptions {
  /** Wakes the extension once after a failed version query (the bridge passes `wakeExtensionWorker`). */
  wake?: (context: BrowserContext, spec: ExtensionSpec) => Promise<void>;
}

const MIN_QUERY_MS = 2000;

async function findExtensionWorker(context: BrowserContext, spec: ExtensionSpec, timeoutMs: number, avoid?: Worker): Promise<Worker> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hosts = context.serviceWorkers().map((w) => ({ w, host: extensionHost(w.url()) })).filter((x) => x.host !== null);
    const matches = hosts.filter((x) => x.host === spec.expectedId).map((x) => x.w);
    if (matches.length > 0) return matches.find((w) => w !== avoid) ?? matches[0]!;
    if (hosts.length > 0) {
      throw new ExtensionError('EXTENSION_NOT_LOADED', `service worker host ${hosts[0]!.host} differs from the expected ID`);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ExtensionError('EXTENSION_NOT_LOADED', `no service worker within ${timeoutMs} ms`);
    await context.waitForEvent('serviceworker', { timeout: remaining }).catch(() => undefined);
  }
}

async function queryManifestVersion(worker: Worker, ms: number): Promise<{ version: unknown } | { failed: 'timeout' | 'error' }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ failed: 'timeout' }>((resolve) => {
    timer = setTimeout(() => resolve({ failed: 'timeout' }), ms);
  });
  try {
    return await Promise.race([
      worker
        .evaluate(() => (globalThis as unknown as { chrome: { runtime: { getManifest(): { version: string } } } }).chrome.runtime.getManifest().version)
        .then((version) => ({ version }), () => ({ failed: 'error' as const })),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function validateLoadedExtension(context: BrowserContext, spec: ExtensionSpec, opts: ValidateLoadedExtensionOptions = {}): Promise<Worker> {
  const timeoutMs = spec.serviceWorkerTimeoutMs ?? 10_000;
  const started = Date.now();
  let worker = await findExtensionWorker(context, spec, timeoutMs);
  let answer = await queryManifestVersion(worker, Math.max(started + timeoutMs - Date.now(), MIN_QUERY_MS));
  if ('failed' in answer && opts.wake) {
    const stale = worker;
    await opts.wake(context, spec).catch(() => undefined);
    worker = await findExtensionWorker(context, spec, timeoutMs, stale);
    answer = await queryManifestVersion(worker, Math.max(timeoutMs, MIN_QUERY_MS));
  }
  if ('failed' in answer) {
    throw new ExtensionError('EXTENSION_NOT_LOADED', answer.failed === 'timeout' ? 'service worker did not answer within the bound' : 'service worker could not be queried');
  }
  if (answer.version !== spec.expectedVersion) {
    throw new ExtensionError('EXTENSION_VERSION_MISMATCH', `loaded ${String(answer.version)}, expected ${spec.expectedVersion}`);
  }
  return worker;
}
