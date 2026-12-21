import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { userInfo } from 'node:os';
import {
  acquireProfileLock,
  ProfileLockError,
  validateLockRoot,
  type OwnershipCheck,
  type ProfileLockHandle,
  type SecureLockRoot,
} from '../infrastructure/runtime/profile_lock.js';
import { findProfileProcesses, type IgnoredUnitBrowser, type ReconciliationResult } from '../infrastructure/runtime/process_reconciliation.js';

/**
 * Exclusive ownership of one salesperson profile for the whole life of its browser (Cycle 1 integration). The
 * BrowserSupervisor launches Chromium only inside a lease a guard granted, keeps the lease until the browser's processes
 * are confirmed gone, and stops using the profile the moment the lease is lost.
 */
export type ProfileOwnershipReason =
  | 'NOT_AUTHORIZED'
  | 'PROFILE_NOT_PROVISIONED'
  | 'UNSAFE_PROFILE'
  | 'LOCK_CONFIG'
  /** Enrollment could not get the new profile's root-owned anchor provisioned (src/worker/profile_anchor.ts). */
  | 'LOCK_PROVISIONING'
  | 'PROFILE_BUSY'
  | 'LOCK_FAILURE'
  | 'OWNERSHIP_UNCONFIRMED'
  | 'PROCESSES_ACTIVE'
  | 'RECONCILIATION_UNCERTAIN'
  | 'OWNERSHIP_LOST'
  | 'BROWSER_NOT_EXITED'
  | 'WORKER_STOPPING';

export class ProfileOwnershipError extends Error {
  constructor(
    readonly reason: ProfileOwnershipReason,
    message: string,
  ) {
    super(`${reason}: ${message}`);
    this.name = 'ProfileOwnershipError';
  }
}

export interface ProfileLease {
  readonly profileDir: string;
  /** The lock helper's PID (kernel guard), for diagnostics. */
  readonly ownerPid: number | undefined;
  /** Synchronous re-confirmation that this lease still owns the profile. */
  verify(): OwnershipCheck;
  /** Called once if ownership is lost without release() (the lock helper died). */
  onLost(listener: (reason: string) => void): void;
  /** Right after launch: remember the browser's processes (PID + start time), so they are waited for even if the
   * profile directory is later renamed or replaced. */
  noteBrowserStarted(): Promise<void>;
  /**
   * Resolves true once no process uses the profile any more: every remembered browser process is gone and
   * reconciliation is CLEAR for the profile path and for wherever the locked directory now lives. With killAfterMs,
   * browser processes still there after that long are sent SIGKILL (each checked by PID and start time first).
   */
  waitUntilProfileFree(opts: { timeoutMs: number; killAfterMs?: number }): Promise<boolean>;
  release(): Promise<void>;
}

export interface ProfileGuard {
  readonly kind: 'kernel' | 'unsafe-development';
  /** Steps 2-7 of the launch sequence: lock root, both kernel locks, ownership confirmed, reconciliation CLEAR. */
  claim(profileDir: string): Promise<ProfileLease>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface KernelProfileGuardOptions {
  lockRoot: SecureLockRoot;
  lockTimeoutMs?: number;
  /** How long a claim waits for an earlier browser tree on the profile to go away before refusing. */
  reconcileTimeoutMs?: number;
  pollMs?: number;
  /** Injectable for deterministic tests; production uses the real /proc scan. */
  find?: typeof findProfileProcesses;
  /**
   * The inventory agent's unit, whose own browser the scan skips (process_reconciliation.ts, ignoredUnitProcess).
   * Absent: every scan is exactly what it was before.
   */
  ignoreUnit?: IgnoredUnitBrowser;
}

/** Field 22 of /proc/PID/stat, or undefined when the process is gone or a zombie. */
function startTimeOf(pid: number): string | undefined {
  try {
    const data = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = data.slice(data.lastIndexOf(')') + 1).trim().split(/\s+/);
    return fields[0] === 'Z' || fields[0] === 'X' ? undefined : fields[19];
  } catch {
    return undefined;
  }
}

/** The production guard: root-provisioned kernel locks plus /proc reconciliation (Linux only). */
export class KernelProfileGuard implements ProfileGuard {
  readonly kind = 'kernel' as const;
  private readonly find: typeof findProfileProcesses;

  constructor(private readonly opts: KernelProfileGuardOptions) {
    this.find = opts.find ?? findProfileProcesses;
  }

  get lockRoot(): SecureLockRoot {
    return this.opts.lockRoot;
  }

  private async reconcile(profileDir: string): Promise<{ result: ReconciliationResult; processes: { pid: number; starttime: string }[] }> {
    try {
      return this.opts.ignoreUnit ? await this.find(profileDir, { ignoreUnit: this.opts.ignoreUnit }) : await this.find(profileDir);
    } catch {
      return { result: 'UNCERTAIN', processes: [] }; // a failed scan proves nothing
    }
  }

  async claim(profileDir: string): Promise<ProfileLease> {
    // Step 2: the lock root must still be the one validated at startup, and still safe.
    let root: SecureLockRoot;
    try {
      root = validateLockRoot(this.opts.lockRoot.path);
    } catch (err) {
      throw new ProfileOwnershipError('LOCK_CONFIG', String(err instanceof Error ? err.message : err));
    }
    if (root.dev !== this.opts.lockRoot.dev || root.ino !== this.opts.lockRoot.ino) {
      throw new ProfileOwnershipError('LOCK_CONFIG', `lock root ${root.path} was replaced since startup`);
    }
    // Steps 3-4: both kernel locks; acquireProfileLock acknowledges only after confirming ownership itself.
    let handle: ProfileLockHandle;
    try {
      handle = await acquireProfileLock(profileDir, { anchorRoot: root.path, timeoutMs: this.opts.lockTimeoutMs ?? 10_000 });
    } catch (err) {
      const code = err instanceof ProfileLockError ? err.code : undefined;
      const message = err instanceof Error ? err.message : String(err);
      if (code === 'ELOCK_CONFIG') throw new ProfileOwnershipError('LOCK_CONFIG', message);
      if (code === 'ELOCK_CONTENTION' || code === 'ELOCK_TIMEOUT') throw new ProfileOwnershipError('PROFILE_BUSY', message);
      throw new ProfileOwnershipError('LOCK_FAILURE', message);
    }
    const giveUp = async (reason: ProfileOwnershipReason, message: string): Promise<never> => {
      if (!handle.isReleased) await handle.release().catch(() => undefined);
      throw new ProfileOwnershipError(reason, message);
    };
    const confirmed = handle.verifyOwnership();
    if (!confirmed.ok) return giveUp('OWNERSHIP_UNCONFIRMED', confirmed.reason);

    // Steps 5-7: holding the lock does NOT prove an earlier browser has exited (G10 V3 gate 6). Launch only on CLEAR;
    // LOCKED and UNCERTAIN block, and after the deadline the claim is refused and the lock given back.
    const deadline = Date.now() + (this.opts.reconcileTimeoutMs ?? 30_000);
    let last: ReconciliationResult = 'UNCERTAIN';
    for (;;) {
      const owned = handle.verifyOwnership();
      if (!owned.ok) return giveUp('OWNERSHIP_LOST', owned.reason);
      last = (await this.reconcile(profileDir)).result;
      if (last === 'CLEAR') {
        const still = handle.verifyOwnership();
        if (!still.ok) return giveUp('OWNERSHIP_LOST', still.reason);
        return this.lease(profileDir, handle);
      }
      if (Date.now() >= deadline) break;
      await sleep(this.opts.pollMs ?? 250);
    }
    return last === 'LOCKED'
      ? giveUp('PROCESSES_ACTIVE', `browser processes still use ${profileDir}`)
      : giveUp('RECONCILIATION_UNCERTAIN', `could not prove that no process uses ${profileDir}`);
  }

  private lease(profileDir: string, handle: ProfileLockHandle): ProfileLease {
    const pollMs = this.opts.pollMs ?? 250;
    let tracked: { pid: number; starttime: string }[] = [];
    /** Where the locked directory lives now, if it moved (the lock helper keeps it open as fd 4). */
    const movedTo = (): string | undefined => {
      if (handle.isReleased) return undefined;
      try {
        const now = readlinkSync(`/proc/${handle.ownerPid}/fd/4`);
        return now !== profileDir && now.startsWith('/') && !now.endsWith(' (deleted)') ? now : undefined;
      } catch {
        return undefined;
      }
    };
    /** True only while `target` provably names the very directory we hold locked (same device and inode, not a link). */
    const namesLockedDirectory = (target: string): boolean => {
      try {
        const st = lstatSync(target, { bigint: true });
        return st.isDirectory() && st.dev === handle.identity.directoryDev && st.ino === handle.identity.directoryIno;
      } catch {
        return false;
      }
    };
    return {
      profileDir,
      ownerPid: handle.ownerPid,
      verify: () => handle.verifyOwnership(),
      onLost: (listener) => handle.onLost(listener),
      noteBrowserStarted: async () => {
        const seen = await this.reconcile(profileDir);
        const known = new Set(tracked.map((p) => `${p.pid}:${p.starttime}`));
        for (const p of seen.processes) if (!known.has(`${p.pid}:${p.starttime}`)) tracked.push(p);
      },
      waitUntilProfileFree: async ({ timeoutMs, killAfterMs }) => {
        const start = Date.now();
        for (;;) {
          const targets = [profileDir];
          const moved = movedTo();
          if (moved) targets.push(moved);
          const scans = await Promise.all(targets.map((t) => this.reconcile(t)));
          tracked = tracked.filter((p) => startTimeOf(p.pid) === p.starttime);
          // While we hold the kernel locks, nobody else may legitimately use the profile: free means our browser is gone
          // AND the profile reconciles CLEAR. Once the locks are gone (helper died), another worker may own the profile
          // by now, so only our own remembered processes count, and only they may be ended. The next claim reconciles.
          const held = !handle.isReleased;
          if (tracked.length === 0 && (!held || scans.every((s) => s.result === 'CLEAR'))) return true;
          const elapsed = Date.now() - start;
          if (killAfterMs !== undefined && elapsed >= killAfterMs) {
            // Processes we did not start are ended only while their path provably names the directory we hold locked.
            // If the profile path was replaced (renamed away and recreated), whatever runs there now may be another
            // account's browser: it is left alone, and the profile is not reported free while it runs.
            const strangers = held ? scans.filter((_, i) => namesLockedDirectory(targets[i]!)).flatMap((s) => s.processes) : [];
            for (const p of [...tracked, ...strangers]) {
              // Only the exact process that was seen using the profile: a reused PID has another start time.
              if (startTimeOf(p.pid) !== p.starttime) continue;
              try {
                process.kill(p.pid, 'SIGKILL');
              } catch {
                /* exited meanwhile */
              }
            }
          }
          if (elapsed >= timeoutMs) return false;
          await sleep(pollMs);
        }
      },
      release: async () => {
        if (!handle.isReleased) await handle.release();
      },
    };
  }
}

/**
 * NO PROTECTION AT ALL: for development machines and the end-to-end suites on Windows/macOS/Linux, where there is no
 * root-provisioned lock root. Only profileGuardFromEnvironment() hands it out, and only on explicit request.
 */
export class UnsafeDevelopmentProfileGuard implements ProfileGuard {
  readonly kind = 'unsafe-development' as const;
  async claim(profileDir: string): Promise<ProfileLease> {
    return {
      profileDir,
      ownerPid: undefined,
      verify: () => ({ ok: true }),
      onLost: () => undefined,
      noteBrowserStarted: async () => undefined,
      waitUntilProfileFree: async () => true,
      release: async () => undefined,
    };
  }
}

export class ProfileGuardConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProfileGuardConfigError';
  }
}

/** The service user of the deployed worker (ops/vm/meta-lister-worker.service). */
const DEPLOYED_WORKER_USER = 'meta-lister-worker';

/** The inventory agent's unit when META_LISTER_INVENTORY_UNIT does not name another (ops/vm/meta-lister-inventory.service). */
export const DEFAULT_INVENTORY_UNIT = 'meta-lister-inventory.service';

/**
 * Which unit's browser the process scan skips, from the two variables the installer sets in the worker unit (drop-in
 * 40-inventory.conf, ops/vm/setup-inventory-agent.sh): META_LISTER_INVENTORY_UID, the inventory user's numeric uid, and
 * META_LISTER_INVENTORY_UNIT (default meta-lister-inventory.service). Without the uid nothing is skipped, whatever the
 * unit name says. A uid that is not a plain positive number (root's 0 included) or a unit name that is not a plain
 * .service name refuses the start: a typo here would otherwise show up only later, as every browser launch blocked
 * while the agent's browser runs.
 */
export function inventoryIgnoreFromEnvironment(env: NodeJS.ProcessEnv = process.env): IgnoredUnitBrowser | undefined {
  const uidRaw = env['META_LISTER_INVENTORY_UID'] ?? '';
  if (uidRaw === '') return undefined;
  const uid = /^[1-9]\d{0,9}$/.test(uidRaw) ? Number(uidRaw) : NaN;
  if (!Number.isSafeInteger(uid) || uid > 0xffff_fffe) throw new ProfileGuardConfigError('META_LISTER_INVENTORY_UID must be the numeric uid of the inventory user (not 0)');
  const unit = env['META_LISTER_INVENTORY_UNIT'] || DEFAULT_INVENTORY_UNIT;
  if (!/^[A-Za-z0-9][A-Za-z0-9:_.@-]{0,200}\.service$/.test(unit)) throw new ProfileGuardConfigError('META_LISTER_INVENTORY_UNIT must be a plain systemd service name ending in .service');
  return { uid, unit };
}

/**
 * Production default: the kernel guard on the lock root named by DREIDAS_LOCK_ROOT, validated now, so a worker with an
 * unset or unsafe lock root refuses to start. META_LISTER_UNSAFE_NO_PROFILE_LOCKS=1 (exactly "1") selects the
 * development guard instead, refused for the deployed worker user and when a lock root is set as well.
 */
export function profileGuardFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  who: { username: string; platform?: NodeJS.Platform } = { username: safeUsername() },
): ProfileGuard {
  if (env['META_LISTER_UNSAFE_NO_PROFILE_LOCKS'] === '1') {
    if (env['DREIDAS_LOCK_ROOT']) throw new ProfileGuardConfigError('META_LISTER_UNSAFE_NO_PROFILE_LOCKS and DREIDAS_LOCK_ROOT are both set: choose one');
    if (who.username === DEPLOYED_WORKER_USER) {
      throw new ProfileGuardConfigError(`refusing META_LISTER_UNSAFE_NO_PROFILE_LOCKS for the deployed worker user ${DEPLOYED_WORKER_USER}`);
    }
    // Linux is where workers are deployed: there the development guard is for test runs only (vitest sets NODE_ENV).
    if ((who.platform ?? process.platform) === 'linux') {
      if (env['NODE_ENV'] !== 'test') throw new ProfileGuardConfigError('META_LISTER_UNSAFE_NO_PROFILE_LOCKS on Linux is only for test runs (NODE_ENV=test)');
      if (!who.username) throw new ProfileGuardConfigError('refusing META_LISTER_UNSAFE_NO_PROFILE_LOCKS: cannot determine the user this worker runs as');
    }
    return new UnsafeDevelopmentProfileGuard();
  }
  // Unset (every box without the inventory agent): undefined, and the guard is built exactly as before.
  const ignoreUnit = inventoryIgnoreFromEnvironment(env);
  try {
    return new KernelProfileGuard({ lockRoot: validateLockRoot(env['DREIDAS_LOCK_ROOT']), ...(ignoreUnit ? { ignoreUnit } : {}) });
  } catch (err) {
    throw new ProfileGuardConfigError(err instanceof Error ? err.message : String(err));
  }
}

function safeUsername(): string {
  try {
    return userInfo().username;
  } catch {
    return '';
  }
}
