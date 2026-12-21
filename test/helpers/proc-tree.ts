import { readdirSync, readFileSync } from 'node:fs';

/** The fields of /proc/<pid>/stat the test harness needs (Linux only). */
export interface ProcStat {
  pid: number;
  /** R running, S sleeping, T stopped, Z zombie, X dead. */
  state: string;
  ppid: number;
  pgid: number;
}

/** Parses one /proc/<pid>/stat line. The process name sits in brackets and may itself contain spaces and ")". */
export function parseStat(pid: number, text: string): ProcStat {
  const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
  return { pid, state: fields[0] ?? '?', ppid: Number(fields[1]), pgid: Number(fields[2]) };
}

export function readStat(pid: number): ProcStat | null {
  try {
    return parseStat(pid, readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return null; // no such process, or not Linux
  }
}

function allPids(): number[] {
  try {
    return readdirSync('/proc')
      .filter((name) => /^\d+$/.test(name))
      .map(Number);
  } catch {
    return [];
  }
}

/** Every live descendant of rootPid (children, grandchildren, ...), following the parent links in /proc. */
export function descendants(rootPid: number): number[] {
  const children = new Map<number, number[]>();
  for (const pid of allPids()) {
    const stat = readStat(pid);
    if (!stat) continue;
    children.set(stat.ppid, [...(children.get(stat.ppid) ?? []), pid]);
  }
  const found: number[] = [];
  const queue = [...(children.get(rootPid) ?? [])];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    found.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return found;
}

/** True while the process exists and is not a zombie. */
export function isAlive(pid: number): boolean {
  const stat = readStat(pid);
  return stat !== null && stat.state !== 'Z' && stat.state !== 'X';
}

export function commandLine(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim();
  } catch {
    return '';
  }
}

/**
 * SIGKILLs a process and everything it started, at once: a process crash, not a power cut (the page cache and the disk
 * cache survive it). Playwright makes each browser the leader of its own process group, so the groups of all
 * descendants are collected first (while the parent links still exist) and killed together with the root's group, then
 * every collected process is killed directly as well.
 * Never signals the group of the process calling this (the test runner).
 */
export function killProcessTree(rootPid: number): void {
  const tree = descendants(rootPid);
  const ownGroup = readStat(process.pid)?.pgid;
  const groups = new Set<number>([rootPid]);
  for (const pid of tree) {
    const pgid = readStat(pid)?.pgid;
    if (pgid) groups.add(pgid);
  }
  if (ownGroup !== undefined) groups.delete(ownGroup);
  for (const pgid of groups) sigkill(-pgid);
  for (const pid of [rootPid, ...tree]) sigkill(pid);
}

function sigkill(target: number): void {
  try {
    process.kill(target, 'SIGKILL');
  } catch {
    // already gone
  }
}
