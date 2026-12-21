import { spawn as nodeSpawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { constants as FSC } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DisplayError,
  type DisplayGeometry,
  type DisplayLease,
  type DisplayLossReason,
  type DisplayProvider,
  type DisplayReadiness,
  type OrphanReport,
} from './display.js';
import { x11Handshake } from './x11_handshake.js';
import { encodeLocalXauthority, encodeWildXauthority } from './xauthority.js';

export { encodeLocalXauthority, encodeWildXauthority, encodeXauthorityEntry, FAMILY_LOCAL, FAMILY_WILD } from './xauthority.js';

/**
 * One Xvfb per account (spec ADR-03/ADR-04). Never xhost, TCP X, `-ac`, or a headless fallback. Nothing under
 * /tmp/.X11-unix or /tmp/.X*-lock is ever unlinked, chmodded or chowned; only our own auth directory is removed.
 */
const GEOMETRY: DisplayGeometry = { width: 1920, height: 1080, depth: 24 };
const STDERR_KEEP = 8 * 1024;

/**
 * Display numbers claimed by live leases in this process, shared by every provider instance. Xvfb with only
 * `-displayfd` creates no /tmp/.X<n>-lock and, with `-nolisten local`, no abstract socket, so a second server would
 * silently rebind the first one's filesystem socket. The provider therefore picks the number itself and passes it.
 */
const claimedDisplays = new Set<number>();
const MAX_DISPLAY_CANDIDATES = 64;

/** Test only: forget every claimed display number. */
export function resetDisplayClaimsForTest(): void {
  claimedDisplays.clear();
}

/** Test seam state: the cookie and socket of each lease stay in this module-private map; nothing here is exported. */
const seamSecrets = new WeakMap<object, { socketPath: string; cookie: Buffer }>();

/**
 * TEST SEAM (used only by tests): presents lease A's cookie to lease B's X server and reports the outcome. The cookie never
 * leaves this module and no cookie byte is logged or put in an error message. Resolves 'AUTH_REJECTED' when B's server
 * refuses A's cookie, 'ACCEPTED' when it takes it (crossAuthCheck(A, A) is the positive control).
 */
export async function crossAuthCheck(leaseA: DisplayLease, leaseB: DisplayLease): Promise<'AUTH_REJECTED' | 'ACCEPTED'> {
  const a = seamSecrets.get(leaseA);
  const b = seamSecrets.get(leaseB);
  if (!a || !b) throw new Error('crossAuthCheck: lease was not created by XvfbDisplayProvider');
  try {
    await x11Handshake(b.socketPath, a.cookie, 2000);
    return 'ACCEPTED';
  } catch (e) {
    if (e instanceof DisplayError && e.code === 'AUTH_REJECTED') return 'AUTH_REJECTED';
    throw new Error(`crossAuthCheck: unexpected handshake failure (${e instanceof DisplayError ? e.code : 'unknown'})`);
  }
}

export interface ChildLike {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  readonly stderr: NodeJS.ReadableStream | null;
  /** stdio[3]: the -displayfd pipe */
  readonly displayFd: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: 'exit', cb: (code: number | null, signal: string | null) => void): unknown;
  once(event: 'error', cb: (err: NodeJS.ErrnoException) => void): unknown;
}

export interface StatLike {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
  mode: number;
  uid: number;
}

export interface XvfbFs {
  lstatSync(p: string): StatLike;
  mkdirSync(p: string, o: { mode: number }): void;
  openSync(p: string, flags: number, mode: number): number;
  writeSync(fd: number, data: Buffer): void;
  closeSync(fd: number): void;
  writeFileSync(p: string, data: string | Buffer, o: { mode: number; flag: string }): void;
  renameSync(a: string, b: string): void;
  readFileSync(p: string, enc: 'utf8'): string;
  readdirSync(p: string): string[];
  readlinkSync(p: string): string;
  rmSync(p: string, o: { recursive: boolean; force: boolean }): void;
}

export interface XvfbDeps {
  spawn(cmd: string, args: string[], env: NodeJS.ProcessEnv): ChildLike;
  fs: XvfbFs;
  handshake(socketPath: string, cookie: Buffer, timeoutMs: number): Promise<DisplayReadiness>;
  /** signal 0 probes; throws when the pid is gone */
  kill(pid: number, signal: NodeJS.Signals | 0): void;
  getuid(): number;
  /** Real uid of a live process, from the Uid: line of /proc/<pid>/status; null when it cannot be read. */
  procUid(pid: number): number | null;
  /** realpath(3); throws when the path does not resolve. */
  realpath(p: string): string;
  hostname(): string;
  platform: NodeJS.Platform;
  now(): Date;
  sleep(ms: number): Promise<void>;
  randomCookie(): Buffer;
}

export interface XvfbOptions {
  runtimeDir?: string;
  xvfbPath?: string;
  readyTimeoutMs?: number;
  releaseGraceMs?: number;
  socketDir?: string;
  /** Xauthority layout. 'wild' is primary; 'local' is the U1 fallback written after -displayfd gives n. */
  xauthLayout?: 'wild' | 'local';
}

function nodeSpawnChild(cmd: string, args: string[], env: NodeJS.ProcessEnv): ChildLike {
  const c = nodeSpawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe'], env, shell: false });
  return Object.defineProperties(c as unknown as ChildLike, {
    displayFd: { get: () => c.stdio[3] as NodeJS.ReadableStream | null },
  });
}

export function defaultXvfbDeps(): XvfbDeps {
  return {
    spawn: nodeSpawnChild,
    fs: nodeFs as unknown as XvfbFs,
    handshake: x11Handshake,
    kill: (pid, sig) => void process.kill(pid, sig),
    getuid: () => process.getuid?.() ?? -1,
    procUid: (pid) => {
      try {
        const m = /^Uid:\s+(\d+)/m.exec(nodeFs.readFileSync(`/proc/${pid}/status`, 'utf8'));
        return m ? Number(m[1]) : null;
      } catch {
        return null;
      }
    },
    realpath: (p) => nodeFs.realpathSync(p),
    hostname: () => os.hostname(),
    platform: process.platform,
    now: () => new Date(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    randomCookie: () => randomBytes(16),
  };
}

export function accountKey(accountId: string): string {
  return createHash('sha256').update(accountId).digest('hex').slice(0, 16);
}

/** Field 22 of /proc/<pid>/stat, parsed after the last ')' (the comm field may hold spaces and parens). */
export function parseProcStatStartTime(stat: string): string {
  const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return rest[19] ?? '';
}

function redact(s: string): string {
  return s.replace(/[0-9a-fA-F]{32,}/g, '<redacted>').replace(/[^\x09\x0a\x20-\x7e]/g, '?');
}

interface OwnerRecord {
  pid: number;
  start_time: string;
  uid: number;
  cgroup: string;
  xvfb_path: string;
  display: string;
}

export class XvfbDisplayProvider implements DisplayProvider {
  private readonly leases = new Map<string, { display: string; serverPid: number }>();
  private readonly pending = new Set<string>();
  private readonly deps: XvfbDeps;
  private readonly x11Root: string;
  private readonly xvfbPath: string;
  private readonly readyTimeoutMs: number;
  private readonly releaseGraceMs: number;
  private readonly socketDir: string;
  private readonly layout: 'wild' | 'local';

  constructor(opts: XvfbOptions = {}, deps: Partial<XvfbDeps> = {}) {
    this.deps = { ...defaultXvfbDeps(), ...deps };
    this.x11Root = path.posix.join((opts.runtimeDir ?? process.env['TMPDIR'] ?? '/tmp').replace(/\\/g, '/'), 'x11');
    this.xvfbPath = opts.xvfbPath ?? 'Xvfb';
    this.readyTimeoutMs = opts.readyTimeoutMs ?? 10_000;
    this.releaseGraceMs = opts.releaseGraceMs ?? 5_000;
    this.socketDir = opts.socketDir ?? '/tmp/.X11-unix';
    this.layout = opts.xauthLayout ?? 'wild';
  }

  active(): readonly { accountId: string; display: string; serverPid: number }[] {
    return [...this.leases].map(([accountId, v]) => ({ accountId, ...v }));
  }

  private insecure(what: string): DisplayError {
    return new DisplayError('AUTH_FILE_INSECURE', what);
  }

  private checkDir(p: string): void {
    const st = this.deps.fs.lstatSync(p);
    if (st.isSymbolicLink() || !st.isDirectory()) throw this.insecure('not a real directory');
    if (st.uid !== this.deps.getuid()) throw this.insecure('directory not owned by the worker uid');
    if ((st.mode & 0o077) !== 0) throw this.insecure('directory has group or other bits');
  }

  private ensureDir(p: string): void {
    const fs = this.deps.fs;
    try {
      fs.lstatSync(p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw this.insecure('cannot stat directory');
      fs.mkdirSync(p, { mode: 0o700 });
    }
    this.checkDir(p);
  }

  private checkFile(p: string): void {
    const st = this.deps.fs.lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile()) throw this.insecure('auth file is not a regular file');
    if (st.uid !== this.deps.getuid()) throw this.insecure('auth file not owned by the worker uid');
    if ((st.mode & 0o777) !== 0o600) throw this.insecure('auth file mode is not 0600');
  }

  /** Claim the lowest free display number synchronously (no await), so concurrent acquires never share one. */
  private claimDisplay(): number {
    const fs = this.deps.fs;
    const exists = (p: string): boolean => {
      try {
        fs.lstatSync(p);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code !== 'ENOENT';
      }
    };
    for (let n = 0; n < MAX_DISPLAY_CANDIDATES; n++) {
      if (claimedDisplays.has(n)) continue;
      if (exists(`${this.socketDir}/X${n}`) || exists(`/tmp/.X${n}-lock`)) continue;
      claimedDisplays.add(n);
      return n;
    }
    throw new DisplayError('DISPLAY_IN_USE', 'no free display number among the first 64');
  }

  async acquire(accountId: string, signal?: AbortSignal): Promise<DisplayLease> {
    if (this.deps.platform !== 'linux') throw new DisplayError('NOT_LINUX');
    if (this.leases.has(accountId) || this.pending.has(accountId)) throw new DisplayError('DISPLAY_IN_USE', 'account already has a display');
    this.pending.add(accountId);
    const fs = this.deps.fs;
    const dir = path.posix.join(this.x11Root, accountKey(accountId));
    const xauth = path.posix.join(dir, 'Xauthority');
    let child: ChildLike | undefined;
    let dirCreated = false;
    let claimed: number | undefined;
    try {
      this.ensureDir(this.x11Root);
      this.ensureDir(dir);
      dirCreated = true;
      const cookie = this.deps.randomCookie();
      try {
        const fd = fs.openSync(xauth, FSC.O_CREAT | FSC.O_EXCL | FSC.O_WRONLY, 0o600);
        try {
          if (this.layout === 'wild') fs.writeSync(fd, encodeWildXauthority(cookie));
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        throw this.insecure('cannot create the auth file exclusively');
      }
      this.checkFile(xauth);

      claimed = this.claimDisplay();
      const args = [`:${claimed}`, '-displayfd', '3', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp', '-nolisten', 'local', '-auth', xauth, '-noreset'];
      const spawned = this.deps.spawn(this.xvfbPath, args, { PATH: process.env['PATH'] ?? '/usr/bin:/bin' });
      child = spawned;
      const startedAt = this.deps.now();
      let stderrTail = '';
      spawned.stderr?.on('data', (d: Buffer) => {
        stderrTail = (stderrTail + d.toString('latin1')).slice(-STDERR_KEEP);
      });
      const tail = () => redact(stderrTail);
      const deadline = Date.now() + this.readyTimeoutMs;

      const display = await this.readDisplayNumber(spawned, deadline, signal, tail);
      if (display !== claimed) throw new DisplayError('HANDSHAKE_FAILED', 'Xvfb reported a different display number than the one requested');
      const socketPath = `${this.socketDir}/X${display}`;
      if (this.layout === 'local') {
        const tmp = `${xauth}.tmp`;
        fs.writeFileSync(tmp, encodeLocalXauthority(cookie, this.deps.hostname(), display), { mode: 0o600, flag: 'wx' });
        fs.renameSync(tmp, xauth);
      }
      const ready = await this.handshakeUntil(socketPath, cookie, deadline, spawned, tail);
      const g = ready.geometry;
      if (g.width !== GEOMETRY.width || g.height !== GEOMETRY.height || g.depth !== GEOMETRY.depth) {
        throw new DisplayError('GEOMETRY_MISMATCH', 'screen is not 1920x1080x24', { width: g.width, height: g.height, depth: g.depth });
      }
      const serverPid = spawned.pid;
      if (serverPid === undefined) throw new DisplayError('HANDSHAKE_FAILED', 'no server pid');
      const owner: OwnerRecord = {
        pid: serverPid,
        start_time: this.safeRead(`/proc/${serverPid}/stat`, parseProcStatStartTime),
        uid: this.deps.getuid(),
        cgroup: this.safeRead(`/proc/${serverPid}/cgroup`, (s) => s.trim()),
        xvfb_path: this.safeLink(`/proc/${serverPid}/exe`) || this.xvfbPath,
        display: `:${display}`,
      };
      fs.writeFileSync(path.posix.join(dir, 'owner.json'), JSON.stringify(owner), { mode: 0o600, flag: 'wx' });

      const lease = this.makeLease(accountId, `:${display}`, socketPath, xauth, dir, cookie, spawned, serverPid, startedAt);
      this.leases.set(accountId, { display: `:${display}`, serverPid });
      this.pending.delete(accountId);
      return lease;
    } catch (err) {
      try {
        if (child) await this.terminate(child);
        if (dirCreated) fs.rmSync(dir, { recursive: true, force: true });
      } finally {
        if (claimed !== undefined) claimedDisplays.delete(claimed);
        this.pending.delete(accountId);
      }
      throw err;
    }
  }

  private safeRead(p: string, f: (s: string) => string): string {
    try {
      return f(this.deps.fs.readFileSync(p, 'utf8'));
    } catch {
      return '';
    }
  }

  private safeLink(p: string): string {
    try {
      return this.deps.fs.readlinkSync(p);
    } catch {
      return '';
    }
  }

  private readDisplayNumber(child: ChildLike, deadline: number, signal: AbortSignal | undefined, stderr: () => string): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      let buf = '';
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => finish(() => reject(new DisplayError('DISPLAY_START_TIMEOUT', 'aborted')));
      const timer = setTimeout(
        () => finish(() => reject(new DisplayError('DISPLAY_START_TIMEOUT', 'no display number in time', { stderr: stderr() }))),
        Math.max(1, deadline - Date.now()),
      );
      signal?.addEventListener('abort', onAbort);
      if (signal?.aborted) return onAbort();
      child.once('error', (e) =>
        finish(() => reject(e.code === 'ENOENT' ? new DisplayError('XVFB_BINARY_MISSING') : new DisplayError('HANDSHAKE_FAILED', 'spawn error', { errno: e.code ?? 'unknown' }))),
      );
      child.once('exit', (code, sig) =>
        finish(() => reject(new DisplayError('HANDSHAKE_FAILED', 'Xvfb exited before it was ready', { exitCode: code ?? -1, signal: sig ?? '', stderr: stderr() }))),
      );
      child.displayFd?.on('data', (d: Buffer) => {
        buf += d.toString('latin1');
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        const n = Number(buf.slice(0, nl).trim());
        if (Number.isInteger(n) && n >= 0) finish(() => resolve(n));
        else finish(() => reject(new DisplayError('HANDSHAKE_FAILED', 'bad -displayfd output')));
      });
    });
  }

  private async handshakeUntil(socketPath: string, cookie: Buffer, deadline: number, child: ChildLike, stderr: () => string): Promise<DisplayReadiness> {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new DisplayError('DISPLAY_START_TIMEOUT', 'handshake never succeeded in time', { stderr: stderr() });
      if (child.exitCode !== null || child.signalCode !== null) throw new DisplayError('HANDSHAKE_FAILED', 'Xvfb exited during readiness', { stderr: stderr() });
      try {
        return await this.deps.handshake(socketPath, cookie, Math.min(remaining, 2000));
      } catch (e) {
        if (e instanceof DisplayError && e.code !== 'HANDSHAKE_FAILED') throw e;
        await this.deps.sleep(50);
      }
    }
  }

  /** SIGTERM our own child, then SIGKILL only while it has not exited (so a reused pid is never signalled). */
  private async terminate(child: ChildLike): Promise<void> {
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    if (exited()) return;
    const gone = new Promise<void>((r) => child.once('exit', () => r()));
    child.kill('SIGTERM');
    await Promise.race([gone, this.deps.sleep(this.releaseGraceMs)]);
    if (!exited()) {
      child.kill('SIGKILL');
      await Promise.race([gone, this.deps.sleep(this.releaseGraceMs)]);
    }
  }

  private makeLease(
    accountId: string,
    display: string,
    socketPath: string,
    xauth: string,
    dir: string,
    cookie: Buffer,
    child: ChildLike,
    serverPid: number,
    startedAt: Date,
  ): DisplayLease {
    let released: Promise<void> | undefined;
    let last: ReturnType<DisplayLease['lastVerify']> = null;
    let resolveLost!: (r: DisplayLossReason) => void;
    const lost = new Promise<DisplayLossReason>((r) => (resolveLost = r));
    child.once('exit', (code, signal) => {
      if (!released) resolveLost({ code: 'DISPLAY_LOST', exitCode: code, signal });
    });
    const isAlive = (): boolean => {
      if (child.exitCode !== null || child.signalCode !== null) return false;
      try {
        this.deps.kill(serverPid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const lease: DisplayLease = {
      accountId,
      display,
      xauthorityPath: xauth,
      geometry: GEOMETRY,
      serverPid,
      startedAt: startedAt.toISOString(),
      lost,
      env: () => ({ DISPLAY: display, XAUTHORITY: xauth }),
      isAlive,
      lastVerify: () => last,
      verify: async () => {
        const at = this.deps.now().toISOString();
        try {
          if (!isAlive()) throw new DisplayError('DISPLAY_LOST', 'Xvfb is not running');
          const r = await this.deps.handshake(socketPath, cookie, 2000);
          const g = r.geometry;
          if (g.width !== GEOMETRY.width || g.height !== GEOMETRY.height || g.depth !== GEOMETRY.depth) {
            throw new DisplayError('GEOMETRY_MISMATCH', 'screen changed', { width: g.width, height: g.height });
          }
          last = { ok: true, at };
          return { ...r, display };
        } catch (e) {
          // The detail is secret-free by contract (server reason string, errno): never cookie bytes.
          last = {
            ok: false,
            code: e instanceof DisplayError ? e.code : 'HANDSHAKE_FAILED',
            at,
            detail: { ...(e instanceof DisplayError ? e.detail : {}), display, socketPath, serverPid },
          };
          throw e;
        }
      },
      release: () => {
        released ??= (async () => {
          try {
            await this.terminate(child);
            this.leases.delete(accountId);
            this.deps.fs.rmSync(dir, { recursive: true, force: true });
          } finally {
            claimedDisplays.delete(Number(display.slice(1)));
          }
        })();
        return released;
      },
    };
    seamSecrets.set(lease, { socketPath, cookie });
    return lease;
  }

  /** The real path of the configured Xvfb binary, or '' when it cannot be resolved (a bare name is searched on PATH). */
  private configuredXvfbReal(): string {
    const tryReal = (p: string): string => {
      try {
        return this.deps.realpath(p);
      } catch {
        return '';
      }
    };
    if (this.xvfbPath.includes('/')) return tryReal(this.xvfbPath);
    for (const d of (process.env['PATH'] ?? '').split(':')) {
      if (!d) continue;
      const r = tryReal(path.posix.join(d, this.xvfbPath));
      if (r) return r;
    }
    return '';
  }

  /**
   * Startup reconciliation. Nothing in owner.json is trusted: the directory and file are validated first, and ownership
   * is read from the live process (exe, real uid, start time, cgroup). Anything that fails is left alone and recorded.
   * Never throws.
   */
  async reconcileOrphans(): Promise<OrphanReport> {
    const fs = this.deps.fs;
    const report: OrphanReport = { killed: [], leftAlone: [] };
    try {
      try {
        fs.lstatSync(this.x11Root);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return report;
        throw e;
      }
      this.checkDir(this.x11Root);
    } catch {
      report.leftAlone.push({ pid: 0, reason: 'AUTH_FILE_INSECURE' });
      return report;
    }
    let keys: string[];
    try {
      keys = fs.readdirSync(this.x11Root);
    } catch {
      return report;
    }
    const ours = new Set([...this.leases.values()].map((l) => l.serverPid));
    for (const key of keys) {
      if (!/^[0-9a-f]{16}$/.test(key)) {
        report.leftAlone.push({ pid: 0, reason: 'ORPHAN_NOT_OURS' });
        continue;
      }
      try {
        await this.reconcileEntry(key, ours, report);
      } catch {
        report.leftAlone.push({ pid: 0, reason: 'ORPHAN_NOT_OURS' });
      }
    }
    return report;
  }

  private async reconcileEntry(key: string, ours: Set<number>, report: OrphanReport): Promise<void> {
    const fs = this.deps.fs;
    const dir = path.posix.join(this.x11Root, key);
    const ownerPath = path.posix.join(dir, 'owner.json');
    try {
      this.checkDir(dir);
      try {
        fs.lstatSync(ownerPath);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; // no record yet: nothing to reconcile
        throw e;
      }
      this.checkFile(ownerPath);
    } catch {
      report.leftAlone.push({ pid: 0, reason: 'AUTH_FILE_INSECURE' });
      return;
    }
    let rec: OwnerRecord;
    try {
      rec = JSON.parse(fs.readFileSync(ownerPath, 'utf8')) as OwnerRecord;
    } catch {
      report.leftAlone.push({ pid: 0, reason: 'ORPHAN_NOT_OURS' });
      return;
    }
    if (rec === null || typeof rec !== 'object' || !Number.isInteger(rec.pid) || rec.pid <= 1) {
      report.leftAlone.push({ pid: 0, reason: 'ORPHAN_NOT_OURS' });
      return;
    }
    const pid = rec.pid;
    if (ours.has(pid)) return;
    let alive = true;
    try {
      this.deps.kill(pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') {
        // EPERM (or anything else): the process exists and is not provably ours.
        report.leftAlone.push({ pid, reason: 'ORPHAN_NOT_OURS' });
        return;
      }
      alive = false;
    }
    if (!alive) {
      fs.rmSync(dir, { recursive: true, force: true }); // the directory passed validation above
      report.leftAlone.push({ pid, reason: 'NOT_RUNNING' });
      return;
    }
    const expectedExe = this.configuredXvfbReal();
    let actualExe = '';
    try {
      actualExe = this.deps.realpath(`/proc/${pid}/exe`);
    } catch {
      /* unreadable: not ours */
    }
    const realUid = this.deps.procUid(pid);
    const matches =
      expectedExe !== '' &&
      actualExe === expectedExe &&
      realUid !== null &&
      realUid === this.deps.getuid() &&
      this.safeRead(`/proc/${pid}/stat`, parseProcStatStartTime) === rec.start_time &&
      this.safeRead(`/proc/${pid}/cgroup`, (x) => x.trim()) === rec.cgroup;
    if (!matches) {
      report.leftAlone.push({ pid, reason: 'ORPHAN_NOT_OURS' });
      return;
    }
    try {
      this.deps.kill(pid, 'SIGTERM');
      for (let i = 0; i < 20; i++) {
        await this.deps.sleep(100);
        try {
          this.deps.kill(pid, 0);
        } catch {
          break;
        }
      }
      try {
        this.deps.kill(pid, 0);
        this.deps.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    } catch {
      /* gone between checks */
    }
    report.killed.push(pid);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
