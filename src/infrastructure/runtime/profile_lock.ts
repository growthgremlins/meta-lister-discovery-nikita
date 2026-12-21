import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync, type BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, isAbsolute, resolve } from 'node:path';

/** The exact kernel objects one acquisition locked, recorded so ownership can be re-confirmed later. */
export interface ProfileLockIdentity {
  readonly canonicalPath: string;
  readonly anchorPath: string;
  readonly lockRoot: SecureLockRoot;
  readonly directoryDev: bigint;
  readonly directoryIno: bigint;
  readonly anchorDev: bigint;
  readonly anchorIno: bigint;
}

export type OwnershipCheck = { ok: true } | { ok: false; reason: string };

export interface ProfileLockHandle {
  /** True once release begins, or immediately if the lock-holder dies. */
  readonly isReleased: boolean;
  /** PID of the supervised helper, for diagnostics and lifecycle verification. */
  readonly ownerPid: number;
  readonly identity: ProfileLockIdentity;
  /**
   * Re-confirms, synchronously, that this handle still owns the profile: the helper is the same live process, its
   * inherited descriptors are the locked anchor and directory, /proc/locks still shows both exclusive flocks, and the
   * lock root, anchor and profile pathnames still name those same inodes. Any doubt returns ok:false.
   */
  verifyOwnership(): OwnershipCheck;
  /** Called once if the helper dies or ownership is lost without release() having been called. */
  onLost(listener: (reason: string) => void): void;
  release(): Promise<void>;
}

export interface ProfileLockOptions {
  timeoutMs?: number;
  /**
   * The root-provisioned lock root (defaults to DREIDAS_LOCK_ROOT). There is no fallback: without one, acquisition is
   * refused with ELOCK_CONFIG. See validateLockRoot() for what "safe" means.
   */
  anchorRoot?: string;
}

export type ProfileLockErrorCode =
  | 'ELOCK_TIMEOUT'
  | 'ELOCK_FAILURE'
  | 'ELOCK_RELEASED'
  | 'ELOCK_CONTENTION'
  /** Refused before any lock was attempted: the lock root, an anchor or the profile path is unsafe or unprovisioned. */
  | 'ELOCK_CONFIG';

export class ProfileLockError extends Error {
  constructor(message: string, public readonly code: ProfileLockErrorCode) {
    super(message);
    this.name = 'ProfileLockError';
  }
}

type Phase = 'ACQUIRING' | 'HELD' | 'RELEASING' | 'RELEASED' | 'LOST';

// A single parent-exit hook supervises all held locks; per-lock hooks caused
// MaxListenersExceededWarning when a dealership had more than ten profiles.
const activeHolders = new Set<ChildProcessWithoutNullStreams>();
let parentExitInstalled = false;
function stopAllHoldersOnParentExit(): void {
  for (const child of activeHolders) {
    try { child.kill('SIGKILL'); } catch { /* EOF provides the fallback */ }
  }
  activeHolders.clear();
  parentExitInstalled = false;
}
function registerHolder(child: ChildProcessWithoutNullStreams): void {
  activeHolders.add(child);
  if (!parentExitInstalled) {
    process.once('exit', stopAllHoldersOnParentExit);
    parentExitInstalled = true;
  }
}
function unregisterHolder(child: ChildProcessWithoutNullStreams): void {
  activeHolders.delete(child);
  if (activeHolders.size === 0 && parentExitInstalled) {
    process.off('exit', stopAllHoldersOnParentExit);
    parentExitInstalled = false;
  }
}

// Runs only after flock has acquired the kernel lock and exec'd this process.
// No helper files or Unix sockets are created. EOF also handles parent death.
const HOLDER_CODE = [
  "process.stdout.write('LOCKED\\n');",
  'process.stdin.resume();',
  "process.stdin.once('end', () => process.exit(0));",
].join('');

/** A lock root that passed validateLockRoot(), with the inode it had then (a later replacement is detectable). */
export interface SecureLockRoot {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

class LockConfigError extends Error {}

/**
 * Validates the lock root that holds the root-provisioned name anchors. Production refuses to start unless this
 * passes (G10 V3 findings 1 and 2):
 * - it is set explicitly (no fallback beside the profiles: the worker owned that directory and could move it);
 * - it is an absolute, already-canonical path (no symlink anywhere in it);
 * - it and EVERY directory above it is a real directory owned by root and not writable by group or other, so the
 *   worker user can neither rename, delete nor replace it or anything on the way to it (a root-owned root inside a
 *   worker-owned directory failed gate 5); sticky world-writable directories such as /tmp are refused as well;
 * - this process cannot write to any of them (catches ACLs and capabilities that mode bits do not show), and this
 *   process is not root (root could replace anything, so nothing would be protected).
 * Nothing is created: the root and its anchors are provisioned by root ahead of time.
 */
export function validateLockRoot(root: string | undefined = process.env['DREIDAS_LOCK_ROOT']): SecureLockRoot {
  try {
    return checkLockRoot(root);
  } catch (error) {
    if (error instanceof LockConfigError) throw new ProfileLockError(error.message, 'ELOCK_CONFIG');
    throw new ProfileLockError(`Unsafe lock root: ${String(error)}`, 'ELOCK_CONFIG');
  }
}

function checkLockRoot(root: string | undefined): SecureLockRoot {
  if (process.platform !== 'linux') throw new LockConfigError('Profile locks need Linux');
  if (root === undefined || root === '') throw new LockConfigError('DREIDAS_LOCK_ROOT is not set: profile locks need an explicit, root-provisioned lock root');
  if (!isAbsolute(root)) throw new LockConfigError(`Lock root must be an absolute path: ${root}`);
  if (process.getuid?.() === 0) throw new LockConfigError('Refusing profile locks as root: a root worker could replace any lock root');
  if (resolve(root) !== root) throw new LockConfigError(`Lock root must be written canonically: ${root}`);
  let canonical: string;
  try {
    canonical = realpathSync(root);
  } catch (error) {
    throw new LockConfigError(`Lock root is not accessible: ${root} (${(error as NodeJS.ErrnoException).code ?? String(error)})`);
  }
  if (canonical !== root) throw new LockConfigError(`Lock root path contains a symlink: ${root} resolves to ${canonical}`);
  let rootStat: BigIntStats | undefined;
  for (let dir = root; ; dir = dirname(dir)) {
    const st = lstatSync(dir, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory()) throw new LockConfigError(`Lock root ancestor is not a plain directory: ${dir}`);
    if (st.uid !== 0n) throw new LockConfigError(`Lock root ancestor ${dir} is owned by uid ${st.uid}, not root`);
    if ((st.mode & 0o022n) !== 0n) throw new LockConfigError(`Lock root ancestor ${dir} is writable by group or other (mode ${(st.mode & 0o7777n).toString(8)})`);
    let writable = true;
    try {
      accessSync(dir, constants.W_OK);
    } catch {
      writable = false;
    }
    if (writable) throw new LockConfigError(`Lock root ancestor ${dir} is writable by this process`);
    rootStat ??= st;
    if (dir === dirname(dir)) break;
  }
  return { path: root, dev: rootStat.dev, ino: rootStat.ino };
}

/** File name of the root-provisioned anchor for one canonical profile path (provisioning tools use the same name). */
export function profileAnchorName(canonicalProfilePath: string): string {
  return `${createHash('sha256').update(resolve(canonicalProfilePath)).digest('hex')}.lock`;
}

/**
 * Opens an existing regular file read-only without ever blocking: O_NONBLOCK makes a FIFO (or a device) at the path
 * return at once instead of waiting for a writer (G10 V3 L13b froze the event loop that way), O_NOFOLLOW refuses a
 * symlink, and the opened object must be a regular file. Never creates anything.
 */
export function openRegularFileNonBlocking(path: string): number {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function sameInode(a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * Two independent identities are required:
 * - a stable, root-provisioned name anchor in the protected lock root, keyed by the canonical profile path (a renamed
 *   or recreated profile path still contends on it);
 * - the actual directory inode (a renamed live profile still contends on it).
 *
 * Nothing is created here: not the profile (enrollment provisions it), not the anchor (root provisions it). The
 * profile path must be canonical; a symlinked spelling would get a different anchor name, so it is refused.
 */
function openLockTargets(profilePath: string, lockRoot: SecureLockRoot): { anchorFd: number; directoryFd: number; identity: ProfileLockIdentity } {
  const logical = resolve(profilePath);
  let canonical: string;
  try {
    canonical = realpathSync(logical);
  } catch (error) {
    throw new Error(`Profile directory is missing or unreadable: ${logical} (${(error as NodeJS.ErrnoException).code ?? String(error)})`);
  }
  if (canonical !== logical) throw new LockConfigError(`Profile path is not canonical: ${logical} resolves to ${canonical}`);
  const directoryBefore = lstatSync(canonical, { bigint: true });
  if (!directoryBefore.isDirectory()) throw new Error('Profile is not a directory');
  const anchor = join(lockRoot.path, profileAnchorName(canonical));
  let anchorByPath: BigIntStats;
  try {
    anchorByPath = lstatSync(anchor, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new LockConfigError(`Lock anchor is not provisioned for ${canonical}: ${anchor}`);
    throw error;
  }
  if (!anchorByPath.isFile()) throw new LockConfigError(`Lock anchor is not a regular file: ${anchor}`);
  if (anchorByPath.uid !== 0n) throw new LockConfigError(`Lock anchor is owned by uid ${anchorByPath.uid}, not root: ${anchor}`);
  if ((anchorByPath.mode & 0o022n) !== 0n) throw new LockConfigError(`Lock anchor is writable by group or other: ${anchor}`);
  let anchorFd: number | undefined;
  let directoryFd: number | undefined;
  try {
    try {
      anchorFd = openRegularFileNonBlocking(anchor);
    } catch (error) {
      throw new LockConfigError(`Lock anchor cannot be opened safely: ${String(error)}`);
    }
    const anchorByFd = fstatSync(anchorFd, { bigint: true });
    if (!sameInode(anchorByFd, anchorByPath) || anchorByFd.uid !== 0n || (anchorByFd.mode & 0o022n) !== 0n) {
      throw new Error('Lock anchor identity changed while opening');
    }
    directoryFd = openSync(canonical, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const directoryAfter = fstatSync(directoryFd, { bigint: true });
    const pathAfter = lstatSync(canonical, { bigint: true });
    if (!directoryAfter.isDirectory() || !sameInode(directoryBefore, directoryAfter) || !sameInode(directoryAfter, pathAfter)) {
      throw new Error('Profile directory identity changed');
    }
    const rootNow = statSync(lockRoot.path, { bigint: true });
    if (!sameInode(rootNow, lockRoot)) throw new LockConfigError(`Lock root was replaced since it was validated: ${lockRoot.path}`);
    return {
      anchorFd,
      directoryFd,
      identity: {
        canonicalPath: canonical,
        anchorPath: anchor,
        lockRoot,
        directoryDev: directoryAfter.dev,
        directoryIno: directoryAfter.ino,
        anchorDev: anchorByFd.dev,
        anchorIno: anchorByFd.ino,
      },
    };
  } catch (error) {
    if (anchorFd !== undefined) closeSync(anchorFd);
    if (directoryFd !== undefined) closeSync(directoryFd);
    throw error;
  }
}

/** Field 22 of /proc/PID/stat (start time), or undefined if the process is gone or a zombie. */
function liveStartTime(pid: number): string | undefined {
  let data: string;
  try {
    data = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return undefined;
  }
  const fields = data.slice(data.lastIndexOf(')') + 1).trim().split(/\s+/);
  if (fields[0] === 'Z' || fields[0] === 'X') return undefined;
  return fields[19];
}

/** True when /proc/PID/fdinfo/FD shows an exclusive flock on exactly this inode (the lock of that open file). */
function fdHoldsExclusiveFlock(pid: number, fd: number, dev: bigint, ino: bigint): boolean {
  const { major, minor } = linuxDeviceNumbers(dev);
  for (const record of readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8').split('\n')) {
    const match = record.match(/^lock:\s+\d+:\s*FLOCK\s+ADVISORY\s+WRITE\s+\S+\s+([0-9a-f]+):([0-9a-f]+):(\d+)\s/i);
    if (match && BigInt(`0x${match[1]}`) === major && BigInt(`0x${match[2]}`) === minor && BigInt(match[3]) === ino) return true;
  }
  return false;
}

function checkOwnership(identity: ProfileLockIdentity, pid: number, startTime: string | undefined): OwnershipCheck {
  try {
    if (startTime === undefined || liveStartTime(pid) !== startTime) return { ok: false, reason: 'lock holder process is gone' };
    const fdAnchor = statSync(`/proc/${pid}/fd/3`, { bigint: true });
    const fdDirectory = statSync(`/proc/${pid}/fd/4`, { bigint: true });
    if (!sameInode(fdAnchor, { dev: identity.anchorDev, ino: identity.anchorIno })) return { ok: false, reason: 'lock holder no longer holds the anchor' };
    if (!sameInode(fdDirectory, { dev: identity.directoryDev, ino: identity.directoryIno })) return { ok: false, reason: 'lock holder no longer holds the profile directory' };
    // The holder's own open file descriptions must carry the exclusive flocks. /proc/PID/fdinfo lists the locks of that
    // exact open file in any PID namespace; /proc/locks hides them in a child namespace, because the recorded owner is
    // the short-lived flock(1) process, which is gone by then.
    if (!fdHoldsExclusiveFlock(pid, 3, identity.anchorDev, identity.anchorIno)) return { ok: false, reason: 'anchor flock is not held by the lock holder' };
    if (!fdHoldsExclusiveFlock(pid, 4, identity.directoryDev, identity.directoryIno)) return { ok: false, reason: 'profile directory flock is not held by the lock holder' };
    const directoryNow = lstatSync(identity.canonicalPath, { bigint: true });
    if (!directoryNow.isDirectory() || !sameInode(directoryNow, { dev: identity.directoryDev, ino: identity.directoryIno })) {
      return { ok: false, reason: 'profile directory path now names a different inode' };
    }
    const anchorNow = lstatSync(identity.anchorPath, { bigint: true });
    if (!anchorNow.isFile() || !sameInode(anchorNow, { dev: identity.anchorDev, ino: identity.anchorIno })) {
      return { ok: false, reason: 'anchor path now names a different inode' };
    }
    const rootNow = lstatSync(identity.lockRoot.path, { bigint: true });
    if (!rootNow.isDirectory() || !sameInode(rootNow, identity.lockRoot)) return { ok: false, reason: 'lock root was replaced' };
    return { ok: true };
  } catch (error) {
    // Missing paths after a rename/delete land here as well.
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, reason: `ownership cannot be confirmed (${code ?? String(error)}): profile directory, anchor or holder unreadable` };
  }
}

/** Match a Linux dev_t + inode against the identity shown by /proc/locks. */
function linuxDeviceNumbers(dev: bigint): { major: bigint; minor: bigint } {
  return {
    major: ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn),
    minor: (dev & 0xffn) | ((dev >> 12n) & ~0xffn),
  };
}

/**
 * Passive status check: never creates directories and never competes for
 * the actual flock. A successful absence check is NOT an acquisition grant;
 * callers must still use acquireProfileLock() immediately before launch.
 */
function observeKernelLock(profilePath: string, anchorRootOption?: string): boolean {
  const canonical = realpathSync(profilePath);
  const before = statSync(canonical, { bigint: true });
  if (!before.isDirectory()) throw new Error('Profile path is not a directory');
  const inodePairs = [{ dev: before.dev, ino: before.ino }];
  // Informational only. Without a configured root only the directory inode can be checked (no fallback location).
  const anchorRoot = anchorRootOption ?? process.env['DREIDAS_LOCK_ROOT'];
  if (anchorRoot) {
    const anchor = join(anchorRoot, profileAnchorName(canonical));
    try {
      const anchorStat = lstatSync(anchor, { bigint: true });
      if (!anchorStat.isFile()) throw new Error('Unsafe anchor');
      inodePairs.push({ dev: anchorStat.dev, ino: anchorStat.ino });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const records = readFileSync('/proc/locks', 'utf8');
  const after = statSync(canonical, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino) {
    throw new Error('Profile identity changed during status observation');
  }
  for (const record of records.split('\n')) {
    const match = record.match(/^\s*\d+:\s+FLOCK\s+ADVISORY\s+(?:READ|WRITE)\s+\S+\s+([0-9a-f]+):([0-9a-f]+):(\d+)\s/i);
    if (!match) continue;
    for (const pair of inodePairs) {
      const { major, minor } = linuxDeviceNumbers(pair.dev);
      if (BigInt(`0x${match[1]}`) === major && BigInt(`0x${match[2]}`) === minor && BigInt(match[3]) === pair.ino) return true;
    }
  }
  return false;
}

/**
 * Linux cross-process exclusive ownership. The shell runs flock in FD mode
 * twice, then execs the Node helper (no separate lock holder process).
 * The helper retains both inherited kernel locks until termination.
 * An explicit LOCKED line is required before any handle is returned.
 */
export async function acquireProfileLock(
  profilePath: string,
  options: ProfileLockOptions = {},
): Promise<ProfileLockHandle> {
  if (process.platform !== 'linux') {
    throw new ProfileLockError('Linux flock is required', 'ELOCK_FAILURE');
  }
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new ProfileLockError('timeoutMs must be a positive integer', 'ELOCK_FAILURE');
  }

  // No fallback: an unset or unsafe lock root is a configuration error, raised before anything is opened.
  const lockRoot = validateLockRoot(options.anchorRoot ?? process.env['DREIDAS_LOCK_ROOT']);
  let targets: ReturnType<typeof openLockTargets>;
  try {
    targets = openLockTargets(profilePath, lockRoot);
  } catch (error) {
    if (error instanceof LockConfigError) throw new ProfileLockError(error.message, 'ELOCK_CONFIG');
    throw new ProfileLockError(`Lock initialization failed: ${String(error)}`, 'ELOCK_FAILURE');
  }
  const identity = targets.identity;
  let holderStartTime: string | undefined;
  const lostListeners: Array<(reason: string) => void> = [];
  let lostReason: string | undefined;

  return new Promise<ProfileLockHandle>((resolve, reject) => {
    let phase: Phase = 'ACQUIRING';
    let settled = false;
    let stdout = '';
    let stderr = '';
    let startupFailure: ProfileLockError | undefined;
    let closeObserved = false;
    let releaseResolve: (() => void) | undefined;
    let releaseReject: ((error: Error) => void) | undefined;
    let releasePromise: Promise<void> | undefined;
    let acquireFallback: ReturnType<typeof setTimeout> | undefined;
    let releaseTerm: ReturnType<typeof setTimeout> | undefined;
    let releaseKill: ReturnType<typeof setTimeout> | undefined;
    let releaseDeadline: ReturnType<typeof setTimeout> | undefined;

    // flock invoked in FD mode never opens / creates a pathname. The shell
    // execs the final Node holder; its fd 3 and 4 remain open while it lives.
    // This prevents the util-linux O_CREAT regular-file race on disappearing
    // profile paths. Both named anchor and inode must be locked to acknowledge.
    const child = spawn(
      '/bin/sh',
      ['-c', 'flock -x -n -E 73 3 || exit $?; flock -x -n -E 73 4 || exit $?; exec "$@"',
       'dreidas-lock-holder', process.execPath, '-e', HOLDER_CODE],
      { stdio: ['pipe', 'pipe', 'pipe', targets.anchorFd, targets.directoryFd] },
    ) as ChildProcessWithoutNullStreams;
    closeSync(targets.anchorFd);
    closeSync(targets.directoryFd);

    const rejectAcquisition = (error: ProfileLockError): void => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
    const clearReleaseTimers = (): void => {
      if (releaseTerm) clearTimeout(releaseTerm);
      if (releaseKill) clearTimeout(releaseKill);
      if (releaseDeadline) clearTimeout(releaseDeadline);
    };
    const terminate = (): void => {
      // ChildProcess.killed only means a signal was sent, NOT that it exited.
      if (!closeObserved && child.pid) {
        try { child.kill('SIGKILL'); } catch { /* process may already have exited */ }
      }
    };
    registerHolder(child);

    const startupTimeout = setTimeout(() => {
      if (phase !== 'ACQUIRING') return;
      startupFailure = new ProfileLockError(`Timed out acquiring ${profilePath}`, 'ELOCK_TIMEOUT');
      // Rejection is delayed until the child has actually closed/reaped.
      terminate();
      acquireFallback = setTimeout(() => {
        rejectAcquisition(new ProfileLockError('Timed out and could not confirm lock-holder termination', 'ELOCK_FAILURE'));
      }, 5_000);
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (phase !== 'ACQUIRING' || startupFailure) return;
      stdout += chunk.toString('utf8');
      if (stdout.length > 256) {
        startupFailure = new ProfileLockError('Invalid lock-holder acknowledgment', 'ELOCK_FAILURE');
        terminate();
        return;
      }
      const newline = stdout.indexOf('\n');
      if (newline === -1) return;
      if (stdout.slice(0, newline) !== 'LOCKED') {
        startupFailure = new ProfileLockError('Invalid lock-holder acknowledgment', 'ELOCK_FAILURE');
        terminate();
        return;
      }
      // Before giving ownership, confirm it: the same live helper holds both locked inodes, /proc/locks shows both
      // exclusive flocks, and the still-visible names point at those inodes (a rename/unlink during spawn fails here).
      holderStartTime = child.pid ? liveStartTime(child.pid) : undefined;
      const confirmed = checkOwnership(identity, child.pid ?? -1, holderStartTime);
      if (!confirmed.ok) {
        startupFailure = new ProfileLockError(`Lock ownership could not be confirmed: ${confirmed.reason}`, 'ELOCK_FAILURE');
        terminate();
        return;
      }
      clearTimeout(startupTimeout);
      phase = 'HELD';
      settled = true;
      resolve(handle);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2_048);
    });
    child.stdin.on('error', () => {
      // EPIPE during a concurrent child exit is handled by its close event.
    });
    child.stdout.on('error', () => {
      if (phase === 'ACQUIRING') {
        startupFailure = new ProfileLockError('Lock-holder stdout failed', 'ELOCK_FAILURE');
        terminate();
      }
    });
    child.on('error', (error) => {
      if (phase === 'ACQUIRING') {
        startupFailure = new ProfileLockError(`Could not spawn flock: ${error.message}`, 'ELOCK_FAILURE');
      }
      // Node normally also emits close after spawn errors.
    });
    child.on('close', (code, signal) => {
      closeObserved = true;
      clearTimeout(startupTimeout);
      if (acquireFallback) clearTimeout(acquireFallback);
      clearReleaseTimers();
      unregisterHolder(child);
      if (phase === 'ACQUIRING') {
        phase = 'LOST';
        rejectAcquisition(startupFailure ?? new ProfileLockError(
          code === 73 ? `Profile already owned: ${profilePath}` :
          `Lock-holder exited before acknowledgment (code=${code}, signal=${signal}): ${stderr}`,
          code === 73 ? 'ELOCK_CONTENTION' : 'ELOCK_FAILURE',
        ));
      } else if (phase === 'HELD') {
        phase = 'LOST';
        lostReason = `lock holder exited unexpectedly (code=${code}, signal=${signal})`;
        for (const listener of lostListeners.splice(0)) {
          try { listener(lostReason); } catch { /* a listener must not break lock bookkeeping */ }
        }
      } else if (phase === 'RELEASING') {
        phase = 'RELEASED';
        releaseResolve?.();
      }
    });

    const handle: ProfileLockHandle = {
      get ownerPid(): number { return child.pid!; },
      get isReleased(): boolean {
        return phase !== 'HELD';
      },
      identity,
      verifyOwnership(): OwnershipCheck {
        if (phase !== 'HELD') return { ok: false, reason: lostReason ?? `lock is ${phase.toLowerCase()}` };
        return checkOwnership(identity, child.pid ?? -1, holderStartTime);
      },
      onLost(listener: (reason: string) => void): void {
        if (phase === 'LOST' && lostReason) {
          listener(lostReason);
          return;
        }
        lostListeners.push(listener);
      },
      async release(): Promise<void> {
        if (phase !== 'HELD') {
          throw new ProfileLockError('Lock is no longer held', 'ELOCK_RELEASED');
        }
        phase = 'RELEASING';
        releasePromise = new Promise<void>((releaseOk, releaseFail) => {
          releaseResolve = releaseOk;
          releaseReject = releaseFail;
          releaseTerm = setTimeout(() => {
            if (!closeObserved) {
              try { child.kill('SIGTERM'); } catch { /* already exited */ }
            }
          }, 800);
          releaseKill = setTimeout(() => terminate(), 2_000);
          releaseDeadline = setTimeout(() => {
            if (closeObserved) return;
            phase = 'LOST';
            releaseReject?.(new ProfileLockError('Cannot confirm lock-holder exit after release', 'ELOCK_FAILURE'));
          }, 6_000);
          try {
            child.stdin.end();
          } catch {
            terminate();
          }
        });
        return releasePromise;
      },
    };
  });
}

/**
 * Best-effort, non-invasive status. FALSE is informational only: it cannot
 * substitute for acquiring the kernel lock. Unreadable state fails closed.
 */
export async function isProfileLocked(profilePath: string, options: Pick<ProfileLockOptions, 'anchorRoot'> = {}): Promise<boolean> {
  if (process.platform !== 'linux') return true;
  try {
    return observeKernelLock(profilePath, options.anchorRoot);
  } catch {
    return true;
  }
}
