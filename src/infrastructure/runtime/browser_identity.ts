import { execFile } from 'node:child_process';
import { readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { BrowserContext } from 'playwright';
import type { BrowserMode } from '../../worker/browser_mode.js';
import type { DisplayLease } from './display.js';

/**
 * Browser identity report (Cycle 2 spec section 5). Logged locally, never sent to the cloud. It reads only /proc
 * entries of the browser tree: no cookies, no profile files, no Xauthority bytes (the path alone is reported).
 */
export interface BrowserIdentityReport {
  account_id: string;
  mode: BrowserMode;
  headless: boolean;
  executable_path: string;
  browser_version: string;
  argv_redacted: string[];
  display: string | null;
  xauthority_path: string | null;
  xvfb_pid: number | null;
  browser_pid: number;
  /** which rule found the browser main: an exact argv element, a token in a retitled cmdline, or Chromium's SingletonLock pid */
  browser_match: 'argv_element' | 'argv_token' | 'singleton_lock';
  process_tree: { pid: number; ppid: number; comm: string; type: string | null }[];
  pss_kib_total: number | null;
  started_at: string;
}

export interface IdentityInput {
  accountId: string;
  mode: BrowserMode;
  headless: boolean;
  profileDir: string;
  executablePath: string;
  context: Pick<BrowserContext, 'browser'>;
  display?: Pick<DisplayLease, 'display' | 'xauthorityPath' | 'serverPid'> | null;
  /** the worker's own pid: the browser's ppid chain must lead to it */
  workerPid?: number;
  procRoot?: string;
  startedAt?: string;
  versionOf?: (exe: string) => Promise<string>;
  /** resolves /proc/<pid>/exe (default: realpathSync); a seam for fake /proc trees. Readable and different from executablePath rejects. */
  readExe?: (procExePath: string) => string;
  /** readlink of <profileDir>/SingletonLock, target `<hostname>-<pid>` (read only); a seam for tests. Throws when absent. */
  readSingletonLock?: (profileDir: string) => string;
}

interface ProcEntry {
  pid: number;
  ppid: number;
  comm: string;
  argv: string[];
}

function readProc(root: string, pid: number): ProcEntry | null {
  try {
    const stat = readFileSync(`${root}/${pid}/stat`, 'utf8');
    const open = stat.indexOf('(');
    const close = stat.lastIndexOf(')');
    if (open < 0 || close < open) return null;
    const rest = stat.slice(close + 2).split(' ');
    const ppid = Number(rest[1]);
    let argv: string[] = [];
    try {
      argv = readFileSync(`${root}/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    } catch {
      // process gone or unreadable
    }
    return { pid, ppid, comm: stat.slice(open + 1, close), argv };
  } catch {
    return null;
  }
}

function scan(root: string): Map<number, ProcEntry> {
  const all = new Map<number, ProcEntry>();
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return all;
  }
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue;
    const e = readProc(root, Number(n));
    if (e) all.set(e.pid, e);
  }
  return all;
}

function leadsTo(all: Map<number, ProcEntry>, pid: number, ancestor: number): boolean {
  let cur = all.get(pid);
  for (let i = 0; cur && i < 64; i++) {
    if (cur.ppid === ancestor) return true;
    cur = all.get(cur.ppid);
  }
  return false;
}

/** No argv strings, paths, hostnames, URLs or environment values: only pids, comms, counts, booleans and enums. */
export type LockState = 'pid' | 'absent' | 'unparsed';
export type MatchKind = 'argv_element' | 'argv_token' | 'singleton_lock';

export interface IdentityDiagnostic {
  worker_pid: number;
  lock: {
    state: LockState;
    pid: number | null;
    in_proc: boolean;
    descends_from_worker: boolean;
    has_type: boolean;
    exe_kind: ExeKind | 'none';
  };
  accepted: number;
  candidates: {
    pid: number;
    ppid: number;
    comm: string;
    argv_fields: number;
    match: 'argv_element' | 'argv_token' | 'none';
    is_lock_pid: boolean;
    exe_kind: ExeKind;
    exact_marker: boolean;
    token_marker: boolean;
    has_type: boolean;
    descends_from_worker: boolean;
    ancestors: { pid: number; comm: string }[];
  }[];
}

/** Thrown when no process (or more than one) provably is this worker's browser for the profile. */
export class BrowserIdentityError extends Error {
  readonly code = 'BROWSER_IDENTITY_UNPROVEN';
  constructor(readonly diagnostic: IdentityDiagnostic) {
    const summary = diagnostic.candidates.map((c) => ({
      pid: c.pid,
      comm: c.comm,
      fields: c.argv_fields,
      match: c.match,
      lock: c.is_lock_pid,
      has_type: c.has_type,
      descends_from_worker: c.descends_from_worker,
      exe_kind: c.exe_kind,
    }));
    super(
      `BROWSER_IDENTITY_UNPROVEN: accepted=${diagnostic.accepted} lock=${JSON.stringify(diagnostic.lock)} ` +
        `${diagnostic.candidates.length} chrome candidates ${JSON.stringify(summary)}`,
    );
    this.name = 'BrowserIdentityError';
  }
}

/**
 * Chromium may retitle its main process (setproctitle): /proc/<pid>/cmdline can be one space-joined field, or a
 * truncated joined field followed by leftover original fields. So every check reads the space-joined text of ALL
 * fields; a token boundary is the start, the end or a space (NUL fields are joined by a space too).
 */
const joinedOf = (argv: string[]): string => argv.join(' ');
const hasToken = (text: string, token: string): boolean => {
  for (let at = text.indexOf(token); at >= 0; at = text.indexOf(token, at + 1)) {
    if ((at === 0 || text[at - 1] === ' ') && (at + token.length === text.length || text[at + token.length] === ' ')) return true;
  }
  return false;
};
const exactMarker = (argv: string[], marker: string): boolean => argv.includes(marker);
const tokenMarker = (argv: string[], marker: string): boolean => !exactMarker(argv, marker) && hasToken(joinedOf(argv), marker);
const hasTypeFlag = (argv: string[]): boolean => /(^| )--type=/.test(joinedOf(argv));

export type ExeKind = 'headed' | 'headless_shell' | 'other' | 'unreadable';

const matchKind = (argv: string[], marker: string): 'argv_element' | 'argv_token' | null =>
  exactMarker(argv, marker) ? 'argv_element' : tokenMarker(argv, marker) ? 'argv_token' : null;

/** Classification only (never the path). 'headless_shell' and 'other' are readable and different: a rejection. */
function exeKind(procExe: string, expected: string, readExe: (p: string) => string): ExeKind {
  try {
    const real = readExe(procExe);
    const base = real.split(/[\\/]/).pop();
    let want = expected;
    try {
      want = realpathSync(expected);
    } catch {
      // expected path not resolvable here: compare as given
    }
    if (real === want || real === expected) return 'headed';
    if (base === 'chrome-headless-shell' || base === 'headless_shell') return 'headless_shell';
    return 'other';
  } catch {
    return 'unreadable';
  }
}

function chain(all: Map<number, ProcEntry>, pid: number): { pid: number; comm: string }[] {
  const out: { pid: number; comm: string }[] = [];
  let cur = all.get(pid);
  while (cur && out.length < 8) {
    const parent = all.get(cur.ppid);
    if (!parent || parent.pid === cur.pid) break;
    out.push({ pid: parent.pid, comm: parent.comm });
    cur = parent;
  }
  return out;
}

/** Chromium's own lock: SingletonLock is a symlink whose target is `<hostname>-<pid>`. Read only; the hostname is never kept. */
function lockPidOf(profileDir: string, read: (profileDir: string) => string): { state: LockState; pid: number | null } {
  let target: string;
  try {
    target = read(profileDir);
  } catch {
    return { state: 'absent', pid: null };
  }
  const m = /-(\d+)$/.exec(String(target));
  const pid = m ? Number(m[1]) : NaN;
  return Number.isSafeInteger(pid) && pid > 0 ? { state: 'pid', pid } : { state: 'unparsed', pid: null };
}

interface Judged {
  all: Map<number, ProcEntry>;
  accepted: { entry: ProcEntry; match: MatchKind }[];
  diagnostic: IdentityDiagnostic;
}

/**
 * A process is this worker's browser main only if it is in the scan, descends from the worker, has no --type= token,
 * has comm 'chrome', is not readably a different executable, and is identified by the SingletonLock pid or a marker.
 */
function judge(i: IdentityInput, root: string, worker: number): Judged {
  const all = scan(root);
  const marker = `--user-data-dir=${i.profileDir}`;
  const readExe = i.readExe ?? realpathSync;
  const lock = lockPidOf(i.profileDir, i.readSingletonLock ?? ((d) => readlinkSync(path.join(d, 'SingletonLock'))));
  const kindOf = (pid: number): ExeKind => exeKind(`${root}/${pid}/exe`, i.executablePath, readExe);
  const accepted: Judged['accepted'] = [];
  for (const e of all.values()) {
    if (e.comm !== 'chrome') continue;
    if (!leadsTo(all, e.pid, worker) || hasTypeFlag(e.argv)) continue;
    const k = kindOf(e.pid);
    if (k === 'headless_shell' || k === 'other') continue;
    const m = matchKind(e.argv, marker);
    if (m) accepted.push({ entry: e, match: m });
    else if (lock.pid === e.pid) accepted.push({ entry: e, match: 'singleton_lock' });
  }
  const lockEntry = lock.pid === null ? undefined : all.get(lock.pid);
  const diagnostic: IdentityDiagnostic = {
    worker_pid: worker,
    lock: {
      state: lock.state,
      pid: lock.pid,
      in_proc: !!lockEntry,
      descends_from_worker: lockEntry ? leadsTo(all, lockEntry.pid, worker) : false,
      has_type: lockEntry ? hasTypeFlag(lockEntry.argv) : false,
      exe_kind: lockEntry ? kindOf(lockEntry.pid) : 'none',
    },
    accepted: accepted.length,
    candidates: [...all.values()]
      .filter((e) => e.comm.includes('chrome'))
      .slice(0, 20)
      .map((e) => ({
        pid: e.pid,
        ppid: e.ppid,
        comm: e.comm,
        argv_fields: e.argv.length,
        match: (matchKind(e.argv, marker) ?? 'none') as 'argv_element' | 'argv_token' | 'none',
        is_lock_pid: lock.pid === e.pid,
        exe_kind: kindOf(e.pid),
        exact_marker: exactMarker(e.argv, marker),
        token_marker: tokenMarker(e.argv, marker),
        has_type: hasTypeFlag(e.argv),
        descends_from_worker: leadsTo(all, e.pid, worker),
        ancestors: chain(all, e.pid),
      })),
  };
  return { all, accepted, diagnostic };
}

/**
 * Token-aware over every field: drops tokens containing '://', and replaces the profile dir wherever it occurs
 * (a path fragment left by a truncated or straddled title is dropped too).
 */
export function redactArgv(argv: string[], accountId: string, profileDir?: string): string[] {
  const placeholder = `<profile:${accountId}>`;
  const full = profileDir ? `--user-data-dir=${profileDir}` : null;
  const out: string[] = [];
  for (const field of argv) {
    const tokens: string[] = [];
    for (const raw of field.split(' ')) {
      if (!raw || raw.includes('://')) continue;
      let t = raw;
      if (profileDir) t = t.split(profileDir).join(placeholder);
      if (t.startsWith('--user-data-dir=')) t = `--user-data-dir=${placeholder}`;
      else if (full && t !== placeholder && t.length >= 4 && t.includes('/') && full.includes(t)) continue;
      tokens.push(t);
    }
    if (tokens.length) out.push(tokens.join(' '));
  }
  return out;
}

const typeOf = (argv: string[]): string | null => /(?:^| )--type=(\S+)/.exec(joinedOf(argv))?.[1] ?? null;

function pssKib(root: string, pid: number): number | null {
  try {
    const m = /^Pss:\s+(\d+) kB/m.exec(readFileSync(`${root}/${pid}/smaps_rollup`, 'utf8'));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

const execVersion = (exe: string): Promise<string> =>
  new Promise((resolve) => {
    execFile(exe, ['--version'], { timeout: 5_000 }, (err, stdout) => resolve(err ? 'unknown' : String(stdout).trim() || 'unknown'));
  });

export async function collectBrowserIdentity(i: IdentityInput): Promise<BrowserIdentityReport> {
  const root = i.procRoot ?? '/proc';
  const worker = i.workerPid ?? process.pid;
  const { all, accepted, diagnostic } = judge(i, root, worker);
  const unique = [...new Map(accepted.map((a) => [a.entry.pid, a])).values()];
  if (unique.length !== 1) throw new BrowserIdentityError({ ...diagnostic, accepted: unique.length });
  const { entry: browser, match } = unique[0]!;
  const tree: BrowserIdentityReport['process_tree'] = [];
  let pss: number | null = null;
  {
    const queue = [browser.pid];
    const seen = new Set<number>();
    while (queue.length) {
      const pid = queue.shift()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      const e = all.get(pid);
      if (!e) continue;
      tree.push({ pid, ppid: e.ppid, comm: e.comm, type: typeOf(e.argv) });
      const p = pssKib(root, pid);
      if (p !== null) pss = (pss ?? 0) + p;
      for (const c of all.values()) if (c.ppid === pid) queue.push(c.pid);
    }
  }
  const exe = i.executablePath;
  let version = i.context.browser()?.version();
  if (!version) version = await (i.versionOf ?? execVersion)(exe);
  return {
    account_id: i.accountId,
    mode: i.mode,
    headless: i.headless,
    executable_path: exe,
    browser_version: version,
    argv_redacted: redactArgv(browser.argv, i.accountId, i.profileDir),
    display: i.display?.display ?? null,
    xauthority_path: i.display?.xauthorityPath ?? null,
    xvfb_pid: i.display?.serverPid ?? null,
    browser_pid: browser.pid,
    browser_match: match,
    process_tree: tree,
    pss_kib_total: pss,
    started_at: i.startedAt ?? new Date().toISOString(),
  };
}
