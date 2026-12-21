import { readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';

export type ReconciliationResult = 'CLEAR' | 'LOCKED' | 'UNCERTAIN';

export interface ProcessStat {
  pid: number;
  comm: string;
  state: string;
  ppid: number;
  /** /proc/PID/stat field 22; keep as a string to avoid rounding. */
  starttime: string;
}

export interface ProcessReconciliationOptions {
  listPids?: () => readonly number[] | Promise<readonly number[]>;
  readProcStat?: (pid: number) => string | Promise<string>;
  readProcCmdline?: (pid: number) => string | Promise<string>;
  readProcExe?: (pid: number) => string | Promise<string>;
  readProcCwd?: (pid: number) => string | Promise<string>;
  /** Injectable fd census for deterministic renamed-directory fixtures. */
  listProcFds?: (pid: number) => readonly number[] | Promise<readonly number[]>;
  readProcFd?: (pid: number, fd: number) => string | Promise<string>;
  /**
   * A browser that is known and not ours: the inventory agent's (meta-lister-inventory.service), which runs under its
   * own system user in its own unit. Its /proc/PID/exe is unreadable to the worker, which without this answers
   * UNCERTAIN and blocks every browser launch on the box. Absent: the scan is exactly what it was before.
   */
  ignoreUnit?: IgnoredUnitBrowser;
  readProcStatus?: (pid: number) => string | Promise<string>;
  readProcCgroup?: (pid: number) => string | Promise<string>;
}

/** The one unit whose processes the scan leaves alone, named by its service user's numeric uid and its unit name. */
export interface IgnoredUnitBrowser {
  uid: number;
  /** For example meta-lister-inventory.service (a system unit: its cgroup is /system.slice/<unit>). */
  unit: string;
}

/** /proc/PID/stat field 2 can contain spaces and parentheses. */
export function parseProcStat(data: string): ProcessStat {
  const firstSpace = data.indexOf(' ');
  const open = data.indexOf('(', firstSpace);
  const close = data.lastIndexOf(')');
  if (firstSpace < 1 || open !== firstSpace + 1 || close <= open) {
    throw new Error('Invalid /proc stat header');
  }
  const pid = Number(data.slice(0, firstSpace));
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Invalid /proc PID');
  const fields = data.slice(close + 1).trim().split(/\s+/);
  // Index 0 is state (field 3), index 1 is PPID (field 4),
  // index 19 is starttime (field 22).
  const ppid = Number(fields[1]);
  const starttime = fields[19];
  if (fields.length < 20 || !Number.isSafeInteger(ppid) || ppid < 0 || !/^\d+$/.test(starttime)) {
    throw new Error('Invalid /proc stat fields');
  }
  return { pid, comm: data.slice(open + 1, close), state: fields[0], ppid, starttime };
}

function isBrowserName(value: string): boolean {
  const name = basename(value.replace(/ \(deleted\)$/, '')).toLowerCase();
  // /proc/PID/stat comm is limited to TASK_COMM_LEN-1 bytes (15), thus
  // chrome-headless-shell becomes chrome-headless and chromium-browser
  // becomes chromium-browse.
  return /^chrome(?:-headless(?:-shell)?)?$/.test(name)
    || /^chromium(?:-[a-z]*)?$/.test(name)
    || /^google-chrome(?:-[a-z]*)?$/.test(name)
    || /^headless_shell$/.test(name);
}

function canonicalPath(path: string): { path: string; exists: boolean } {
  try {
    return { path: realpathSync(path), exists: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { path: resolve(path), exists: false };
  }
}

/** The last --user-data-dir wins, as observed with Chromium on the G10. */
function extractProfileArgument(data: string): { kind: 'VALUE'; value: string; helper: boolean }
  | { kind: 'NONE'; helper: boolean }
  | { kind: 'MALFORMED'; helper: boolean } {
  const argv = data.split('\0').filter(Boolean);
  if (!argv.length) return { kind: 'MALFORMED', helper: false };
  let last: string | undefined;
  let invalid = false;
  let helper = false;
  if (argv.length >= 2) {
    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i];
      if (arg.startsWith('--type=')) helper = true;
      if (arg.startsWith('--user-data-dir=')) {
        last = arg.slice('--user-data-dir='.length);
        if (!last) invalid = true;
      } else if (arg === '--user-data-dir') {
        const next = argv[i + 1];
        if (!next || next.startsWith('--')) invalid = true;
        else { last = next; i += 1; }
      }
    }
  } else {
    // Chromium overwrites argv with a single process-title string. Its
    // effective args are space-separated, rather than the original NUL argv.
    const title = argv[0];
    helper = /(?:^|\s)--type(?:=|\s+)/.test(title);
    const flag = /(?:^|\s)--user-data-dir(?:=|\s+)(.*?)(?=\s+--[a-zA-Z][a-zA-Z0-9-]*(?:=|\s|$)|$)/g;
    for (const match of title.matchAll(flag)) {
      last = match[1].trim();
      if (!last) invalid = true;
    }
    // A malformed flag without a value must not be treated as absent.
    if (/(?:^|\s)--user-data-dir(?:\s|$)/.test(title) && last === undefined) invalid = true;
  }
  if (invalid) return { kind: 'MALFORMED', helper };
  return last === undefined ? { kind: 'NONE', helper } : { kind: 'VALUE', value: last, helper };
}

function stat(pid: number, options: ProcessReconciliationOptions): string | Promise<string> {
  return options.readProcStat ? options.readProcStat(pid) : readFileSync(`/proc/${pid}/stat`, 'utf8');
}
function exe(pid: number, options: ProcessReconciliationOptions): string | Promise<string> {
  return options.readProcExe ? options.readProcExe(pid) : readlinkSync(`/proc/${pid}/exe`);
}
function cmdline(pid: number, options: ProcessReconciliationOptions): string | Promise<string> {
  return options.readProcCmdline ? options.readProcCmdline(pid) : readFileSync(`/proc/${pid}/cmdline`, 'utf8');
}
function cwd(pid: number, options: ProcessReconciliationOptions): string | Promise<string> {
  return options.readProcCwd ? options.readProcCwd(pid) : readlinkSync(`/proc/${pid}/cwd`);
}

function status(pid: number, options: ProcessReconciliationOptions): string | Promise<string> {
  return options.readProcStatus ? options.readProcStatus(pid) : readFileSync(`/proc/${pid}/status`, 'utf8');
}
function cgroup(pid: number, options: ProcessReconciliationOptions): string | Promise<string> {
  return options.readProcCgroup ? options.readProcCgroup(pid) : readFileSync(`/proc/${pid}/cgroup`, 'utf8');
}

/**
 * Whether a process belongs to the configured unit (options.ignoreUnit) and so is "known, not ours". IGNORED only when
 * every one of these holds:
 *   - all four uids (real, effective, saved, filesystem) on the one `Uid:` line of /proc/PID/status are the unit's uid;
 *   - the one `0::` line of /proc/PID/cgroup is exactly /system.slice/<unit>: the kernel writes it and only root moves
 *     a process between cgroups, so another user's process (or the same user outside the unit) cannot claim it;
 *   - /proc/PID/stat, read again afterwards, still shows the start time of `first` (the PID was not reused meanwhile).
 * EXITED when status, cgroup or the second stat is gone (ENOENT), which the scan treats like any exited process.
 * Everything else (another read error, a missing or doubled line, any mismatch) is NOT_IGNORED: the scan then does
 * exactly what it does without an ignore spec. The command line is never read here: a process chooses its own.
 */
export async function ignoredUnitProcess(
  pid: number, first: ProcessStat, options: ProcessReconciliationOptions,
): Promise<'IGNORED' | 'EXITED' | 'NOT_IGNORED'> {
  const spec = options.ignoreUnit;
  if (!spec || !Number.isSafeInteger(spec.uid) || spec.uid < 0 || !spec.unit || spec.unit.includes('/')) return 'NOT_IGNORED';
  try {
    const uidLines = (await status(pid, options)).split('\n').filter((line) => line.startsWith('Uid:'));
    const uids = uidLines.length === 1 ? /^Uid:[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]*$/.exec(uidLines[0]) : null;
    if (!uids || !uids.slice(1).every((value) => value === String(spec.uid))) return 'NOT_IGNORED';
    const unified = (await cgroup(pid, options)).split('\n').filter((line) => line.startsWith('0::'));
    if (unified.length !== 1 || unified[0] !== `0::/system.slice/${spec.unit}`) return 'NOT_IGNORED';
    const again = parseProcStat(await stat(pid, options));
    return again.pid === first.pid && again.starttime === first.starttime ? 'IGNORED' : 'NOT_IGNORED';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'EXITED' : 'NOT_IGNORED';
  }
}

type BrowserRecord = { ppid: number; starttime: string; kind: 'PROFILE' | 'HELPER' | 'UNKNOWN'; path?: string; fdMatchesTarget: boolean; pathMatchesTarget: boolean };
type Identity = { dev: bigint; ino: bigint };

/**
 * Answers "is this path, or a directory above it, the target profile directory?" by device and inode number, never by
 * pathname text: a bind mount (or any other alias) of the profile has a different name but the same (dev, ino), so a
 * pathname comparison alone reported CLEAR for an active profile (G10 V3 R11). Results are cached per reconciliation.
 *
 * A path is looked up in this process's view and, for a browser whose root or mount namespace differs from ours, also
 * through /proc/PID/root (its own view); a match in either counts. Missing names (ENOENT/ENOTDIR) just move the walk
 * up a level; any other lookup error is thrown, so the caller fails closed with UNCERTAIN.
 */
class TargetIdentity {
  private readonly cache = new Map<string, Identity | null>();
  private readonly views = new Map<number, boolean>();
  private readonly ownMountNamespace: string | undefined;
  private readonly ownRoot: Identity | undefined;

  constructor(readonly target: string, readonly id: Identity, private readonly realProcesses: boolean) {
    if (realProcesses) {
      this.ownMountNamespace = readlinkSync('/proc/self/ns/mnt');
      const st = statSync('/', { bigint: true });
      this.ownRoot = { dev: st.dev, ino: st.ino };
    }
  }

  private lookup(path: string): Identity | null {
    const cached = this.cache.get(path);
    if (cached !== undefined) return cached;
    let found: Identity | null = null;
    try {
      const st = statSync(path, { bigint: true });
      found = { dev: st.dev, ino: st.ino };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
    this.cache.set(path, found);
    return found;
  }

  private matches(found: Identity | null): boolean {
    return found !== null && found.dev === this.id.dev && found.ino === this.id.ino;
  }

  /** Whether pid sees the filesystem through a different root or mount namespace than this process. */
  private foreignView(pid: number): boolean {
    if (!this.realProcesses) return false;
    const known = this.views.get(pid);
    if (known !== undefined) return known;
    let foreign = true; // unknown view: also look through /proc/PID/root (more lookups, never fewer)
    try {
      const st = statSync(`/proc/${pid}/root`, { bigint: true });
      foreign = readlinkSync(`/proc/${pid}/ns/mnt`) !== this.ownMountNamespace || st.dev !== this.ownRoot!.dev || st.ino !== this.ownRoot!.ino;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error; // process gone mid-scan: caller re-checks
    }
    this.views.set(pid, foreign);
    return foreign;
  }

  /** True when `path` or one of its ancestors is the target directory, in our view or the process's own view. */
  containsPath(pid: number, path: string): boolean {
    const clean = resolve(path.replace(/ \(deleted\)$/, ''));
    if (clean === this.target || clean.startsWith(this.target + sep)) return true;
    const foreign = this.foreignView(pid);
    for (let dir = clean; ; dir = dirname(dir)) {
      if (this.matches(this.lookup(dir))) return true;
      if (foreign && this.matches(this.lookup(`/proc/${pid}/root${dir === '/' ? '' : dir}`))) return true;
      if (dir === dirname(dir)) return false;
    }
  }

  /** True when the open file behind /proc/PID/fd/FD is the target directory itself. */
  isOpenTarget(pid: number, fd: number): boolean {
    if (!this.realProcesses) return false;
    try {
      const st = statSync(`/proc/${pid}/fd/${fd}`, { bigint: true });
      return st.dev === this.id.dev && st.ino === this.id.ino;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; // closed while we looked
      throw error;
    }
  }
}

/** Inspect actual browser file handles to detect profiles renamed after launch or reached through another name.
 * Command-line paths are *not* authoritative: Chromium keeps file handles
 * under the moved directory even after the old path is recreated, and a bind
 * mount shows the same files under a different path.
 */
async function hasOpenHandleInTarget(
  pid: number, target: TargetIdentity, options: ProcessReconciliationOptions,
): Promise<boolean> {
  // Synthetic PID fixtures without FD hooks exercise argument parsing only.
  // Real production scans always use /proc/<pid>/fd.
  if (options.listPids && !options.listProcFds && !options.readProcFd) return false;
  const list = options.listProcFds
    ? await options.listProcFds(pid)
    : readdirSync(`/proc/${pid}/fd`).filter((value) => /^\d+$/.test(value)).map(Number);
  for (const fd of list) {
    if (!Number.isSafeInteger(fd) || fd < 0) throw new Error('Invalid FD');
    let path: string;
    try {
      path = options.readProcFd
        ? await options.readProcFd(pid, fd)
        : readlinkSync(`/proc/${pid}/fd/${fd}`);
    } catch (error) {
      // File descriptors close constantly while browser pages load.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (!isAbsolute(path)) continue; // socket:[…], pipe:[…], anon_inode:…
    if (target.containsPath(pid, path)) return true;
    if (!options.readProcFd && target.isOpenTarget(pid, fd)) return true;
  }
  return false;
}

/**
 * Fail-closed /proc inspection. A matching verified browser => LOCKED;
 * all observed browsers attributable to other existing profiles => CLEAR;
 * everything else that could conceal an owner => UNCERTAIN.
 */
export async function reconcileProfileWithProcesses(
  profilePath: string,
  options: ProcessReconciliationOptions = {},
): Promise<ReconciliationResult> {
  return scanProfile(profilePath, options);
}

/** A browser process that uses a profile, identified by PID and start time (so a reused PID is never mistaken). */
export interface ProfileProcess {
  pid: number;
  starttime: string;
}

/**
 * Same scan as reconcileProfileWithProcesses, and on LOCKED also the processes that use the profile: every browser
 * whose open files or user-data-dir are in it, and every browser process descended from one. The supervisor uses
 * this to confirm the old browser tree is gone, and to end it if it does not exit on its own.
 */
export async function findProfileProcesses(
  profilePath: string,
  options: ProcessReconciliationOptions = {},
): Promise<{ result: ReconciliationResult; processes: ProfileProcess[] }> {
  const processes: ProfileProcess[] = [];
  const result = await scanProfile(profilePath, options, processes);
  return { result, processes: result === 'LOCKED' ? processes : [] };
}

async function scanProfile(
  profilePath: string,
  options: ProcessReconciliationOptions,
  collect?: ProfileProcess[],
): Promise<ReconciliationResult> {
  if (process.platform !== 'linux') return 'UNCERTAIN';

  let target: string;
  let targetExists: boolean;
  let targetIdentity: { dev: bigint; ino: bigint };
  let identity: TargetIdentity;
  let pids: readonly number[];
  try {
    const canonicalTarget = canonicalPath(profilePath);
    target = canonicalTarget.path;
    targetExists = canonicalTarget.exists;
    // A missing path can be a renamed/unlinked profile with active FDs.
    // We cannot certify CLEAR for it based on process argv alone.
    if (!targetExists) return 'UNCERTAIN';
    const fingerprint = statSync(target, { bigint: true });
    if (!fingerprint.isDirectory()) return 'UNCERTAIN';
    targetIdentity = { dev: fingerprint.dev, ino: fingerprint.ino };
    identity = new TargetIdentity(target, targetIdentity, !options.listPids);
    pids = options.listPids
      ? await options.listPids()
      : readdirSync('/proc').filter((item) => /^\d+$/.test(item)).map(Number);
  } catch {
    return 'UNCERTAIN';
  }

  const browsers = new Map<number, BrowserRecord>();
  for (const pid of pids) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return 'UNCERTAIN';
    let first: ProcessStat;
    try {
      first = parseProcStat(await stat(pid, options));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; // exited before inspection
      return 'UNCERTAIN';
    }
    if (first.pid !== pid) return 'UNCERTAIN';
    if (first.state === 'Z' || first.state === 'X') continue;
    // The inventory agent's unit (when configured): known, not ours, and never read further. Decided before the exe
    // read, which for another user's browser fails and would answer UNCERTAIN below.
    if (options.ignoreUnit && (await ignoredUnitProcess(pid, first, options)) !== 'NOT_IGNORED') continue;

    let executable: string;
    try {
      executable = await exe(pid, options);
    } catch {
      // A truncated chrome-headless comm is still suspicious, even for
      // another user whose /proc/PID/exe is EACCES.
      if (isBrowserName(first.comm)) return 'UNCERTAIN';
      continue;
    }
    if (!isBrowserName(first.comm) && !isBrowserName(executable)) continue;
    if (!isBrowserName(executable)) return 'UNCERTAIN';

    let cmd: string;
    let second: ProcessStat;
    try {
      cmd = await cmdline(pid, options);
      second = parseProcStat(await stat(pid, options));
    } catch {
      return 'UNCERTAIN';
    }
    if (second.pid !== first.pid || second.starttime !== first.starttime ||
        second.state === 'Z' || second.state === 'X') return 'UNCERTAIN';

    const argument = extractProfileArgument(cmd);
    if (argument.kind === 'MALFORMED') return 'UNCERTAIN';
    if (argument.kind === 'NONE') {
      let fdMatchesTarget: boolean;
      try { fdMatchesTarget = await hasOpenHandleInTarget(pid, identity, options); }
      catch { return 'UNCERTAIN'; }
      try {
        const last = parseProcStat(await stat(pid, options));
        if (last.starttime !== first.starttime || last.pid !== first.pid) return 'UNCERTAIN';
      } catch { return 'UNCERTAIN'; }
      browsers.set(pid, { ppid: first.ppid, starttime: first.starttime, kind: argument.helper ? 'HELPER' : 'UNKNOWN', fdMatchesTarget, pathMatchesTarget: false });
      continue;
    }
    let candidate: { path: string; exists: boolean };
    try {
      const path = isAbsolute(argument.value)
        ? argument.value
        : resolve(await cwd(pid, options), argument.value);
      candidate = canonicalPath(path);
    } catch {
      return 'UNCERTAIN';
    }
    // A profile renamed while Chromium retained open FDs must never be
    // reported CLEAR for its new name just because argv holds the old path.
    if (!candidate.exists) return 'UNCERTAIN';
    // Re-check PID identity after the potentially slow cwd/path resolution.
    try {
      const final = parseProcStat(await stat(pid, options));
      if (final.pid !== first.pid || final.starttime !== first.starttime || final.state === 'Z') return 'UNCERTAIN';
    } catch { return 'UNCERTAIN'; }
    // The user-data-dir is compared by (dev, ino) too, and a user-data-dir INSIDE the profile also writes into it.
    let pathMatchesTarget: boolean;
    let fdMatchesTarget: boolean;
    try {
      pathMatchesTarget = candidate.path === target || identity.containsPath(pid, candidate.path);
      fdMatchesTarget = await hasOpenHandleInTarget(pid, identity, options);
    } catch { return 'UNCERTAIN'; }
    try {
      const last = parseProcStat(await stat(pid, options));
      if (last.pid !== first.pid || last.starttime !== first.starttime) return 'UNCERTAIN';
    } catch { return 'UNCERTAIN'; }
    browsers.set(pid, { ppid: first.ppid, starttime: first.starttime, kind: 'PROFILE', path: candidate.path, fdMatchesTarget, pathMatchesTarget });
  }

  const users = [...browsers].filter(([, b]) => b.fdMatchesTarget || b.pathMatchesTarget).map(([pid]) => pid);
  if (users.length > 0) {
    if (collect) {
      // The matching browsers plus every browser process descended from one (zygotes, renderers, crash handlers).
      const owners = new Set(users);
      const descends = (pid: number, seen = new Set<number>()): boolean => {
        if (owners.has(pid)) return true;
        const item = browsers.get(pid);
        if (!item || seen.has(pid)) return false;
        seen.add(pid);
        return descends(item.ppid, seen);
      };
      for (const [pid, b] of browsers) if (descends(pid)) collect.push({ pid, starttime: b.starttime });
    }
    return 'LOCKED';
  }
  // Chrome's zygote/renderer/utility children often have no profile flag;
  // attribute them by their verified ancestry. Orphans stay UNKNOWN.
  function ancestorProfile(pid: number, seen: Set<number> = new Set()): string | undefined {
    if (seen.has(pid)) return undefined;
    seen.add(pid);
    const item = browsers.get(pid);
    if (!item) return undefined;
    if (item.kind === 'PROFILE') return item.path;
    if (item.kind === 'UNKNOWN') return undefined;
    return ancestorProfile(item.ppid, seen);
  }
  for (const [pid, browser] of browsers) {
    if (browser.kind === 'UNKNOWN') return 'UNCERTAIN';
    if (browser.kind === 'HELPER' && ancestorProfile(pid) === undefined) return 'UNCERTAIN';
  }
  try {
    const final = statSync(target, { bigint: true });
    if (!final.isDirectory() || final.dev !== targetIdentity.dev || final.ino !== targetIdentity.ino) {
      return 'UNCERTAIN';
    }
  } catch { return 'UNCERTAIN'; }
  return 'CLEAR';
}
