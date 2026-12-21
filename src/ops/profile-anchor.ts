import { randomBytes, createPublicKey } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRegularFileNonBlocking, profileAnchorName } from '../infrastructure/runtime/profile_lock.js';
import { verifyB64 } from '../shared/crypto.js';
import { isSafeId } from '../shared/ids.js';
import { profileGrantText } from '../shared/signing.js';

/*
 * Root-side provisioning of profile lock anchors (Cycle 1 deployment). The worker's profile locks (src/infrastructure/
 * runtime/profile_lock.ts) need one root-owned anchor per salesperson profile, in a root-owned lock root the worker
 * cannot write. This program is the only thing that creates them. It runs as root in three ways:
 *
 *   serve <instance>        one request from the worker, through the socket unit meta-lister-profile-anchor.socket
 *                           (Accept=yes: systemd starts one short-lived, sandboxed copy per connection and passes the
 *                           peer's uid in <instance>). Input: one JSON line {v:1, op:"provision", account_id, grant} or
 *                           {v:1, op:"ping"}. Output: one JSON line. Nothing else is accepted.
 *   provision-existing      at install or upgrade (install-worker.sh): an anchor for every profile already on disk.
 *   pin-trust --identity F  after pairing (pair-worker.sh) and at upgrade: pins the cloud key and device ids root trusts.
 *   check                   read-only preflight: lock root, trust, every profile anchored.
 *
 * What it never does: accept a path from the worker (only an account id; the profile path and the anchor name are
 * computed here from root's own configuration), follow a symlink, write outside the lock root and the trust file, open
 * or change anything in a profile, or replace, unlink, rename or modify an existing anchor. An anchor appears only fully
 * formed (written under a temporary name, then hard-linked into place, which fails rather than replace), so concurrent
 * and interrupted provisioning is safe and simply runs again.
 */

export interface AnchorConfig {
  /** Root-owned 0755 directory that holds the anchors; DREIDAS_LOCK_ROOT of the worker. */
  lockRoot: string;
  /** The worker's profiles directory: <data dir>/profiles. */
  profilesDir: string;
  /** Root-owned JSON with the device ids and the cloud signing key, pinned at pairing. */
  trustFile: string;
  /** The only user the socket may serve. */
  workerUser: string;
}

export const PRODUCTION_CONFIG: AnchorConfig = Object.freeze({
  lockRoot: '/var/lib/meta-lister-profile-locks',
  profilesDir: '/var/lib/meta-lister-worker/profiles',
  trustFile: '/etc/meta-lister/device-trust.json',
  workerUser: 'meta-lister-worker',
});

/** Root's own configuration. Overrides exist for tests; the production units set none. The worker cannot set them. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): AnchorConfig {
  return {
    lockRoot: env['META_LISTER_ANCHOR_LOCK_ROOT'] || PRODUCTION_CONFIG.lockRoot,
    profilesDir: env['META_LISTER_ANCHOR_PROFILES_DIR'] || PRODUCTION_CONFIG.profilesDir,
    trustFile: env['META_LISTER_ANCHOR_TRUST_FILE'] || PRODUCTION_CONFIG.trustFile,
    workerUser: env['META_LISTER_ANCHOR_WORKER_USER'] || PRODUCTION_CONFIG.workerUser,
  };
}

export type AnchorErrorCode =
  | 'BAD_REQUEST'
  | 'NOT_AUTHORIZED'
  | 'NOT_CONFIGURED'
  | 'UNSAFE_LOCK_ROOT'
  | 'UNSAFE_PROFILE'
  | 'ANCHOR_UNSAFE'
  | 'FAILED';

export class AnchorError extends Error {
  constructor(
    readonly code: AnchorErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AnchorError';
  }
}

const DOCS = 'docs/ops/PROFILE_LOCKS.md';
const errno = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;
const TEMP_PREFIX = '.anchor-tmp-';
const TEMP_NAME = /^\.anchor-tmp-[0-9a-f]{32}$/;
/** A temporary file older than this belongs to a copy that is no longer running (the unit caps a copy at 30 s). */
const STALE_TEMP_MS = 120_000;

/**
 * `dir` and every directory above it: absolute, written canonically, no symlink, real directories owned by root and not
 * writable by group or other. Returns the stat of `dir` itself.
 */
export function checkRootOwnedTree(dir: string, what: string, code: AnchorErrorCode): BigIntStats {
  if (!path.isAbsolute(dir) || path.resolve(dir) !== dir) throw new AnchorError(code, `${what} must be an absolute path written canonically: ${dir}`);
  let real: string;
  try {
    real = realpathSync(dir);
  } catch (error) {
    throw new AnchorError(code, `${what} ${dir} is missing or unreadable (${errno(error) ?? String(error)})`);
  }
  if (real !== dir) throw new AnchorError(code, `${what} ${dir} goes through a symlink (it resolves to ${real})`);
  let first: BigIntStats | undefined;
  for (let d = dir; ; d = path.dirname(d)) {
    const st = lstatSync(d, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory()) throw new AnchorError(code, `${what}: ${d} is not a plain directory`);
    if (st.uid !== 0n) throw new AnchorError(code, `${what}: ${d} is owned by uid ${st.uid}, not root`);
    if ((st.mode & 0o022n) !== 0n) throw new AnchorError(code, `${what}: ${d} is writable by group or other (mode ${(st.mode & 0o7777n).toString(8)})`);
    first ??= st;
    if (d === path.dirname(d)) break;
  }
  return first;
}

/** Why a file could not be read, without quoting any of its content (JSON.parse errors include an excerpt). */
function readProblem(error: unknown): string {
  if (error instanceof SyntaxError) return 'not valid JSON';
  return errno(error) ?? (error instanceof Error ? error.message : String(error));
}

/** Reads a small regular file without following a symlink and without blocking on a FIFO. */
function readSmallFile(file: string, maxBytes: number): string {
  const fd = openRegularFileNonBlocking(file);
  try {
    const size = fstatSync(fd).size;
    if (size > maxBytes) throw new Error(`${file} is larger than ${maxBytes} bytes`);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** The uid of a local user, from /etc/passwd (root's own file; no NSS lookups). */
export function uidOf(user: string, passwdFile = '/etc/passwd'): number {
  for (const line of readFileSync(passwdFile, 'utf8').split('\n')) {
    const fields = line.split(':');
    if (fields[0] === user && fields.length >= 3 && /^\d+$/.test(fields[2]!)) return Number(fields[2]);
  }
  throw new AnchorError('NOT_CONFIGURED', `user ${user} does not exist on this machine`);
}

export interface DeviceTrust {
  version: 1;
  tenant_id: string;
  dealership_id: string;
  device_id: string;
  cloud_signing_public_key_pem: string;
}

/** The fields root trusts, checked; anything else in the input is dropped. */
export function validateTrust(value: unknown, source: string): DeviceTrust {
  const v = (value ?? {}) as Record<string, unknown>;
  for (const field of ['tenant_id', 'dealership_id', 'device_id'] as const) {
    if (typeof v[field] !== 'string' || !isSafeId(v[field] as string)) throw new AnchorError('NOT_CONFIGURED', `${source}: ${field} is missing or not an id`);
  }
  const pem = v['cloud_signing_public_key_pem'];
  if (typeof pem !== 'string' || pem.length > 1024 || !pem.includes('-----BEGIN PUBLIC KEY-----')) {
    throw new AnchorError('NOT_CONFIGURED', `${source}: cloud_signing_public_key_pem is missing or not a public key`);
  }
  try {
    if (createPublicKey(pem).asymmetricKeyType !== 'ed25519') throw new Error('not an Ed25519 key');
  } catch (error) {
    throw new AnchorError('NOT_CONFIGURED', `${source}: cloud signing key is unusable (${error instanceof Error ? error.message : String(error)})`);
  }
  return {
    version: 1,
    tenant_id: v['tenant_id'] as string,
    dealership_id: v['dealership_id'] as string,
    device_id: v['device_id'] as string,
    cloud_signing_public_key_pem: pem,
  };
}

/** The pinned trust: a root-owned, not group/other-writable regular file in a root-owned tree. */
export function loadTrust(file: string): DeviceTrust {
  checkRootOwnedTree(path.dirname(file), 'device trust folder', 'NOT_CONFIGURED');
  let st: BigIntStats;
  try {
    st = lstatSync(file, { bigint: true });
  } catch (error) {
    if (errno(error) === 'ENOENT') {
      throw new AnchorError('NOT_CONFIGURED', `no device trust at ${file}: pair-worker.sh writes it at pairing; for a box paired earlier, install-worker.sh pins it (${DOCS})`);
    }
    throw error;
  }
  if (!st.isFile() || st.uid !== 0n || (st.mode & 0o022n) !== 0n) {
    throw new AnchorError('NOT_CONFIGURED', `device trust ${file} is not a root-owned regular file that only root can write`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readSmallFile(file, 16_384));
  } catch (error) {
    throw new AnchorError('NOT_CONFIGURED', `device trust ${file} cannot be read (${readProblem(error)})`);
  }
  if ((parsed as { version?: unknown } | null)?.version !== 1) throw new AnchorError('NOT_CONFIGURED', `device trust ${file} has an unknown version`);
  return validateTrust(parsed, file);
}

/** The worker's profiles directory: absent (nothing enrolled yet), or a canonical plain directory the worker owns. */
function checkProfilesDir(cfg: AnchorConfig, workerUid: number): 'absent' | 'present' {
  if (!path.isAbsolute(cfg.profilesDir) || path.resolve(cfg.profilesDir) !== cfg.profilesDir) {
    throw new AnchorError('NOT_CONFIGURED', `profiles directory must be an absolute path written canonically: ${cfg.profilesDir}`);
  }
  let st: BigIntStats;
  try {
    st = lstatSync(cfg.profilesDir, { bigint: true });
  } catch (error) {
    if (errno(error) === 'ENOENT') return 'absent';
    throw new AnchorError('UNSAFE_PROFILE', `profiles directory ${cfg.profilesDir} is unreadable (${errno(error) ?? String(error)})`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new AnchorError('UNSAFE_PROFILE', `profiles directory ${cfg.profilesDir} is not a plain directory`);
  if (st.uid !== BigInt(workerUid)) throw new AnchorError('UNSAFE_PROFILE', `profiles directory ${cfg.profilesDir} is owned by uid ${st.uid}, not the worker (uid ${workerUid})`);
  let real: string;
  try {
    real = realpathSync(cfg.profilesDir);
  } catch (error) {
    throw new AnchorError('UNSAFE_PROFILE', `profiles directory ${cfg.profilesDir} cannot be resolved (${errno(error) ?? String(error)})`);
  }
  if (real !== cfg.profilesDir) throw new AnchorError('UNSAFE_PROFILE', `profiles directory ${cfg.profilesDir} goes through a symlink (it resolves to ${real})`);
  return 'present';
}

/** One account's profile: absent (enrollment creates it next), or a plain directory the worker owns. Never opened. */
function profileState(profile: string, workerUid: number): 'absent' | 'present' {
  let st: BigIntStats;
  try {
    st = lstatSync(profile, { bigint: true });
  } catch (error) {
    if (errno(error) === 'ENOENT') return 'absent';
    throw new AnchorError('UNSAFE_PROFILE', `profile ${profile} is unreadable (${errno(error) ?? String(error)})`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new AnchorError('UNSAFE_PROFILE', `profile ${profile} is not a plain directory`);
  if (st.uid !== BigInt(workerUid)) throw new AnchorError('UNSAFE_PROFILE', `profile ${profile} is owned by uid ${st.uid}, not the worker (uid ${workerUid})`);
  return 'present';
}

/** The checks profile_lock.ts makes before it locks an anchor, plus no special mode bits. */
export function inspectAnchor(anchor: string): 'valid' | 'missing' {
  let st: BigIntStats;
  try {
    st = lstatSync(anchor, { bigint: true });
  } catch (error) {
    if (errno(error) === 'ENOENT') return 'missing';
    throw new AnchorError('ANCHOR_UNSAFE', `anchor ${anchor} is unreadable (${errno(error) ?? String(error)})`);
  }
  const problem = !st.isFile()
    ? 'is not a regular file'
    : st.uid !== 0n
      ? `is owned by uid ${st.uid}, not root`
      : (st.mode & 0o7022n) !== 0n
        ? `has mode ${(st.mode & 0o7777n).toString(8)} (writable by group or other, or special bits)`
        : undefined;
  if (problem) throw new AnchorError('ANCHOR_UNSAFE', `existing anchor ${anchor} ${problem}; it was left unchanged (${DOCS}, "An unsafe anchor")`);
  return 'valid';
}

/** Temporary files of copies that died before they finished (they are never anchors: anchors are <sha256>.lock). */
function removeStaleTemps(lockRoot: string, now = Date.now()): void {
  for (const name of readdirSync(lockRoot)) {
    if (!TEMP_NAME.test(name)) continue;
    const file = path.join(lockRoot, name);
    try {
      const st = lstatSync(file);
      if (st.isFile() && now - st.mtimeMs > STALE_TEMP_MS) unlinkSync(file);
    } catch {
      // another copy removed it
    }
  }
}

function fsyncDirectory(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export interface EnsureResult {
  result: 'CREATED' | 'EXISTS';
  anchor: string;
  profile: string;
}

/**
 * Creates the anchor of one canonical profile path in a validated lock root, unless a valid one is there. Never
 * replaces, unlinks or modifies an existing anchor: a valid one is kept as it is (EXISTS), an unsafe one is refused.
 */
export function ensureAnchor(lockRoot: string, profile: string, testHooks: { beforeLink?: () => void } = {}): EnsureResult {
  const anchor = path.join(lockRoot, profileAnchorName(profile));
  removeStaleTemps(lockRoot);
  if (inspectAnchor(anchor) === 'valid') return { result: 'EXISTS', anchor, profile };
  const temp = path.join(lockRoot, `${TEMP_PREFIX}${randomBytes(16).toString('hex')}`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  let created: { dev: bigint; ino: bigint } = { dev: -1n, ino: -1n };
  let linked = false;
  try {
    try {
      fchmodSync(fd, 0o644); // whatever the umask was
      const text = Buffer.from(`meta-lister profile lock anchor v1\nprofile ${profile}\n`, 'utf8');
      writeSync(fd, text, 0, text.length, 0);
      fsyncSync(fd);
      const st = fstatSync(fd, { bigint: true });
      created = { dev: st.dev, ino: st.ino };
    } finally {
      closeSync(fd);
    }
    try {
      testHooks.beforeLink?.(); // tests only: another request finishing first, exactly here
      linkSync(temp, anchor); // atomic, and fails with EEXIST instead of replacing
      linked = true;
    } catch (error) {
      if (errno(error) !== 'EEXIST') throw error;
    }
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // already gone
    }
  }
  fsyncDirectory(lockRoot);
  if (inspectAnchor(anchor) !== 'valid') throw new AnchorError('FAILED', `anchor ${anchor} is missing right after it was created`);
  if (linked) {
    const st = lstatSync(anchor, { bigint: true });
    if (st.dev !== created.dev || st.ino !== created.ino) throw new AnchorError('FAILED', `anchor ${anchor} changed identity right after it was created`);
    return { result: 'CREATED', anchor, profile };
  }
  return { result: 'EXISTS', anchor, profile }; // a concurrent request made it first; it was validated above
}

/** "<n>-<pid>-<uid>": the instance name systemd gives each connection of an Accept=yes AF_UNIX socket. */
export function peerUidFromInstance(instance: string | undefined): number | undefined {
  const match = /^\d+-\d+-(\d+)$/.exec(instance ?? '');
  return match ? Number(match[1]) : undefined;
}

export type AnchorResponse =
  | { v: 1; ok: true; op: 'ping' }
  | { v: 1; ok: true; op: 'provision'; result: 'CREATED' | 'EXISTS'; anchor: string; profile: string }
  | { v: 1; ok: false; code: AnchorErrorCode; message: string };

/** One request from the worker. `peerUid` comes from systemd (SO_PEERCRED), never from the request. */
export function handleRequest(cfg: AnchorConfig, peerUid: number | undefined, line: string): AnchorResponse {
  try {
    const workerUid = uidOf(cfg.workerUser);
    if (peerUid === undefined) throw new AnchorError('NOT_AUTHORIZED', 'cannot tell which user asked (no peer credentials)');
    if (peerUid !== workerUid) throw new AnchorError('NOT_AUTHORIZED', `uid ${peerUid} may not ask; only ${cfg.workerUser} (uid ${workerUid}) may`);
    let request: Record<string, unknown>;
    try {
      request = JSON.parse(line) as Record<string, unknown>;
    } catch {
      throw new AnchorError('BAD_REQUEST', 'the request is not one JSON line');
    }
    if (request === null || typeof request !== 'object' || Array.isArray(request) || request['v'] !== 1) {
      throw new AnchorError('BAD_REQUEST', 'unknown request version');
    }
    const keys = Object.keys(request).sort().join(',');
    if (request['op'] === 'ping' && keys === 'op,v') {
      checkRootOwnedTree(cfg.lockRoot, 'lock root', 'UNSAFE_LOCK_ROOT');
      loadTrust(cfg.trustFile);
      checkProfilesDir(cfg, workerUid);
      return { v: 1, ok: true, op: 'ping' };
    }
    if (request['op'] !== 'provision' || keys !== 'account_id,grant,op,v') throw new AnchorError('BAD_REQUEST', 'expected {v:1, op:"provision", account_id, grant} or {v:1, op:"ping"}');
    const accountId = request['account_id'];
    const grant = request['grant'];
    if (typeof accountId !== 'string' || !isSafeId(accountId)) throw new AnchorError('BAD_REQUEST', 'account_id is not an id');
    if (typeof grant !== 'string' || grant.length === 0 || grant.length > 256 || !/^[A-Za-z0-9+/=]+$/.test(grant)) {
      throw new AnchorError('NOT_AUTHORIZED', `no valid profile grant for ${accountId} (the cloud signs one with each sign-in request)`);
    }
    // Authorization: the cloud key pinned at pairing signed "this device may hold this account's profile".
    const trust = loadTrust(cfg.trustFile);
    const text = profileGrantText({ tenant_id: trust.tenant_id, dealership_id: trust.dealership_id, device_id: trust.device_id, account_id: accountId });
    if (!verifyB64(trust.cloud_signing_public_key_pem, text, grant)) {
      throw new AnchorError('NOT_AUTHORIZED', `the profile grant for ${accountId} is not the cloud's signature for this device and dealership`);
    }
    // Canonical profile identity: computed here, from root's configuration and the checked id only.
    checkRootOwnedTree(cfg.lockRoot, 'lock root', 'UNSAFE_LOCK_ROOT');
    checkProfilesDir(cfg, workerUid);
    const profile = path.join(cfg.profilesDir, accountId);
    profileState(profile, workerUid);
    const done = ensureAnchor(cfg.lockRoot, profile);
    return { v: 1, ok: true, op: 'provision', ...done };
  } catch (error) {
    if (error instanceof AnchorError) return { v: 1, ok: false, code: error.code, message: error.message };
    return { v: 1, ok: false, code: 'FAILED', message: error instanceof Error ? error.message : String(error) };
  }
}

export interface ExistingReport {
  anchored: EnsureResult[];
  /** Names that are not account ids: never a profile, nothing to do. */
  skipped: { name: string; reason: string }[];
  /** Account-id entries that cannot be anchored (not a worker-owned plain directory, or an unsafe anchor): fail closed. */
  failed: { name: string; reason: string }[];
}

/**
 * Install and upgrade: an anchor for every profile already on disk (for example the TEST sellers enrolled before this
 * release). Profiles are only looked at, never opened or changed. Names that are not account ids are skipped; an
 * account-id entry that is not a worker-owned plain directory, or whose anchor is unsafe, is reported as failed and left
 * exactly as it is. dryRun creates nothing.
 */
export function provisionExisting(cfg: AnchorConfig, opts: { dryRun?: boolean } = {}): ExistingReport {
  const workerUid = uidOf(cfg.workerUser);
  checkRootOwnedTree(cfg.lockRoot, 'lock root', 'UNSAFE_LOCK_ROOT');
  const report: ExistingReport = { anchored: [], skipped: [], failed: [] };
  if (checkProfilesDir(cfg, workerUid) === 'absent') return report;
  // The worker owns the folder above, so it could swap `profiles` while root lists it: list it only if it stayed the same.
  const before = lstatSync(cfg.profilesDir, { bigint: true });
  const names = readdirSync(cfg.profilesDir).sort();
  const after = lstatSync(cfg.profilesDir, { bigint: true });
  if (checkProfilesDir(cfg, workerUid) !== 'present' || before.dev !== after.dev || before.ino !== after.ino) {
    throw new AnchorError('UNSAFE_PROFILE', `profiles directory ${cfg.profilesDir} changed while it was listed`);
  }
  for (const name of names) {
    if (!isSafeId(name)) {
      report.skipped.push({ name, reason: 'not an account id' });
      continue;
    }
    const profile = path.join(cfg.profilesDir, name);
    try {
      if (profileState(profile, workerUid) !== 'present') continue; // removed meanwhile
      if (opts.dryRun) {
        const anchor = path.join(cfg.lockRoot, profileAnchorName(profile));
        report.anchored.push({ result: inspectAnchor(anchor) === 'valid' ? 'EXISTS' : 'CREATED', anchor, profile });
      } else {
        report.anchored.push(ensureAnchor(cfg.lockRoot, profile));
      }
    } catch (error) {
      report.failed.push({ name, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return report;
}

/**
 * Pins what root trusts from the worker's identity file: the device and dealership ids and the cloud signing key the
 * worker pinned at pairing. Run as root right after pairing (pair-worker.sh, replace: true) or at the first upgrade of
 * a box paired earlier (install-worker.sh). A pinned trust that differs is never replaced unless asked.
 */
export function pinTrust(cfg: AnchorConfig, identityFile: string, opts: { replace?: boolean } = {}): 'WRITTEN' | 'UNCHANGED' {
  let identity: unknown;
  try {
    identity = JSON.parse(readSmallFile(identityFile, 65_536));
  } catch (error) {
    throw new AnchorError('NOT_CONFIGURED', `cannot read the worker identity ${identityFile} (${readProblem(error)})`);
  }
  const trust = validateTrust(identity, identityFile);
  const text = `${JSON.stringify(trust, null, 2)}\n`;
  const dir = path.dirname(cfg.trustFile);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  checkRootOwnedTree(dir, 'device trust folder', 'NOT_CONFIGURED');
  let current: DeviceTrust | undefined;
  if (existsQuiet(cfg.trustFile)) {
    try {
      current = loadTrust(cfg.trustFile);
    } catch (error) {
      if (!opts.replace) throw error; // an unusable pinned trust is replaced only on purpose (fresh pairing)
    }
  }
  if (current && JSON.stringify(current) === JSON.stringify(trust)) return 'UNCHANGED';
  if (current && !opts.replace) {
    throw new AnchorError('NOT_CONFIGURED', `the pinned device trust ${cfg.trustFile} differs from ${identityFile}; it was left unchanged (pair again on purpose: ${DOCS})`);
  }
  const temp = `${cfg.trustFile}.tmp-${randomBytes(8).toString('hex')}`;
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  try {
    fchmodSync(fd, 0o644);
    const bytes = Buffer.from(text, 'utf8');
    writeSync(fd, bytes, 0, bytes.length, 0);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, cfg.trustFile);
  fsyncDirectory(dir);
  return 'WRITTEN';
}

function existsQuiet(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

export interface CheckReport {
  problems: string[];
  notes: string[];
}

/** Read-only preflight as root: what install-worker.sh checks before it starts the worker. */
export function checkInstallation(cfg: AnchorConfig): CheckReport {
  const report: CheckReport = { problems: [], notes: [] };
  const attempt = (what: string, work: () => void) => {
    try {
      work();
    } catch (error) {
      report.problems.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  let workerUid: number | undefined;
  attempt('worker user', () => {
    workerUid = uidOf(cfg.workerUser);
  });
  attempt('lock root', () => {
    checkRootOwnedTree(cfg.lockRoot, 'lock root', 'UNSAFE_LOCK_ROOT');
    report.notes.push(`lock root ${cfg.lockRoot} is root-owned and only root can write it`);
  });
  attempt('device trust', () => {
    const trust = loadTrust(cfg.trustFile);
    report.notes.push(`device trust pinned for device ${trust.device_id} (dealership ${trust.dealership_id})`);
  });
  if (workerUid !== undefined && report.problems.length === 0) {
    attempt('profiles', () => {
      const existing = provisionExisting(cfg, { dryRun: true });
      for (const a of existing.anchored) {
        if (a.result === 'EXISTS') report.notes.push(`profile ${a.profile} has its anchor ${path.basename(a.anchor)}`);
        else report.problems.push(`profile ${a.profile} has no anchor yet (run provision-existing)`);
      }
      for (const s of existing.skipped) report.notes.push(`not a profile, skipped: ${s.name} (${s.reason})`);
      for (const f of existing.failed) report.problems.push(`profile ${f.name} cannot be anchored: ${f.reason}`);
      if (existing.anchored.length === 0) report.notes.push('no profiles yet');
    });
  }
  return report;
}

/** Reads one request line from the connection (at most 8 KiB, at most 5 s). */
function readRequestLine(input: NodeJS.ReadableStream, timeoutMs = 5_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffered = '';
    const timer = setTimeout(() => finish(new AnchorError('BAD_REQUEST', 'no complete request line within 5 s')), timeoutMs);
    const finish = (result: string | Error) => {
      clearTimeout(timer);
      input.removeAllListeners('data');
      input.removeAllListeners('end');
      input.removeAllListeners('error');
      input.pause();
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    input.setEncoding?.('utf8');
    input.on('data', (chunk: string) => {
      buffered += chunk;
      const newline = buffered.indexOf('\n');
      if (newline !== -1) finish(buffered.slice(0, newline));
      else if (buffered.length > 8_192) finish(new AnchorError('BAD_REQUEST', 'request line longer than 8 KiB'));
    });
    input.on('end', () => finish(new AnchorError('BAD_REQUEST', 'connection closed before a complete request line')));
    input.on('error', (error) => finish(error instanceof Error ? error : new Error(String(error))));
  });
}

async function serve(cfg: AnchorConfig, instance: string | undefined): Promise<number> {
  const peerUid = peerUidFromInstance(instance);
  let response: AnchorResponse;
  try {
    response = handleRequest(cfg, peerUid, await readRequestLine(process.stdin));
  } catch (error) {
    response = { v: 1, ok: false, code: error instanceof AnchorError ? error.code : 'FAILED', message: error instanceof Error ? error.message : String(error) };
  }
  // One line to the journal per request: who asked and what happened (never the grant).
  const what = response.ok ? (response.op === 'ping' ? 'ping ok' : `${response.result} ${path.basename(response.anchor)} for ${response.profile}`) : `refused ${response.code}: ${response.message}`;
  process.stderr.write(`[profile-anchor] peer_uid=${peerUid ?? 'unknown'} ${what}\n`);
  await new Promise<void>((resolve) => process.stdout.write(`${JSON.stringify(response)}\n`, () => resolve()));
  return response.ok ? 0 : 1;
}

function usage(): string {
  return [
    'Usage (as root): node profile-anchor.js <command>',
    '  serve <instance>                 one worker request on stdin/stdout (started by meta-lister-profile-anchor.socket)',
    '  provision-existing [--dry-run]   an anchor for every profile already on disk',
    '  pin-trust --identity <file> [--replace]   pin the device ids and cloud key from the worker identity',
    '  check                            read-only preflight of the lock root, the trust and every profile',
  ].join('\n');
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const [command, ...rest] = argv;
  const cfg = configFromEnv(env);
  const say = (line: string) => process.stdout.write(`[profile-anchor] ${line}\n`);
  const fail = (line: string) => process.stderr.write(`[profile-anchor] ERROR: ${line}\n`);
  if (process.platform !== 'linux') {
    fail('profile anchors need Linux');
    return 2;
  }
  if (process.getuid?.() !== 0) {
    fail(`run this as root (sudo)${command ? `: ${command}` : ''}`);
    return 2;
  }
  try {
    switch (command) {
      case 'serve':
        return await serve(cfg, rest[0]);
      case 'provision-existing': {
        const dryRun = rest.includes('--dry-run');
        if (rest.some((a) => a !== '--dry-run')) throw new AnchorError('BAD_REQUEST', usage());
        const report = provisionExisting(cfg, { dryRun });
        for (const a of report.anchored) say(`${dryRun && a.result === 'CREATED' ? 'WOULD CREATE' : a.result} ${path.basename(a.anchor)} for ${a.profile}`);
        for (const s of report.skipped) say(`SKIPPED ${s.name}: ${s.reason}`);
        for (const f of report.failed) fail(`FAILED ${f.name}: ${f.reason}`);
        say(`${report.anchored.length} profile(s) anchored${dryRun ? ' (dry run: nothing created)' : ''}, ${report.skipped.length} skipped, ${report.failed.length} failed`);
        return report.failed.length === 0 ? 0 : 1;
      }
      case 'pin-trust': {
        const at = rest.indexOf('--identity');
        const identity = at === -1 ? undefined : rest[at + 1];
        if (!identity) throw new AnchorError('BAD_REQUEST', usage());
        const outcome = pinTrust(cfg, identity, { replace: rest.includes('--replace') });
        say(`device trust ${outcome === 'WRITTEN' ? 'pinned' : 'already pinned'}: ${cfg.trustFile}`);
        return 0;
      }
      case 'check': {
        const report = checkInstallation(cfg);
        for (const note of report.notes) say(`ok: ${note}`);
        for (const problem of report.problems) fail(problem);
        say(report.problems.length === 0 ? 'profile lock provisioning: ready' : `profile lock provisioning: NOT ready (${report.problems.length} problem(s); ${DOCS})`);
        return report.problems.length === 0 ? 0 : 1;
      }
      default:
        process.stderr.write(`${usage()}\n`);
        return 2;
    }
  } catch (error) {
    fail(error instanceof AnchorError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/**
 * Run as a program, not imported. Compared by real path: the units start it through the /opt/meta-lister-platform/current
 * symlink, while import.meta.url is the resolved file, so a plain URL comparison never matched there (seen in the CI
 * rehearsal: every copy exited 0 without answering).
 */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  // A copy never outlives its request (the unit also caps it with RuntimeMaxSec).
  setTimeout(() => process.exit(3), 20_000).unref();
  void main(process.argv.slice(2)).then((code) => process.exit(code));
}
