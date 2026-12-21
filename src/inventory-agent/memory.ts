import { readdirSync, readFileSync } from 'node:fs';

/*
 * Memory readings for the agent's health report and for the "do not start a browser on a machine short of memory"
 * rule. Linux only (the box); everywhere else the machine reading is "unknown" and the floor is not applied.
 */

const MIB = 1024 * 1024;

/** MemAvailable from the text of /proc/meminfo, in MiB; null when the line is missing. */
export function parseMemAvailableMib(meminfo: string): number | null {
  const m = /^MemAvailable:\s+(\d+)\s*kB/m.exec(meminfo);
  return m ? Math.floor(Number(m[1]) / 1024) : null;
}

export type MemoryReader = () => number | null;

/** The machine's MemAvailable in MiB, or null where it cannot be read (not Linux). */
export const readMachineAvailableMib: MemoryReader = () => {
  if (process.platform !== 'linux') return null;
  try {
    return parseMemAvailableMib(readFileSync('/proc/meminfo', 'utf8'));
  } catch {
    return null;
  }
};

interface ProcEntry {
  ppid: number;
  rssKb: number;
}

function readProcEntry(pid: number): ProcEntry | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const ppid = /^PPid:\s+(\d+)/m.exec(status);
    const rss = /^VmRSS:\s+(\d+)\s*kB/m.exec(status);
    return ppid ? { ppid: Number(ppid[1]), rssKb: rss ? Number(rss[1]) : 0 } : null;
  } catch {
    return null; // the process ended between the listing and the read
  }
}

/**
 * Resident memory, in MiB, of this process plus everything it started (the browser's processes and the private
 * display). On Linux this walks /proc by parent pid; elsewhere it is this process alone.
 */
export function readTreeResidentMib(): number {
  const own = process.memoryUsage().rss;
  if (process.platform !== 'linux') return Math.round(own / MIB);
  try {
    const entries = new Map<number, ProcEntry>();
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      const entry = readProcEntry(Number(name));
      if (entry) entries.set(Number(name), entry);
    }
    const children = new Map<number, number[]>();
    for (const [pid, entry] of entries) {
      const list = children.get(entry.ppid);
      if (list) list.push(pid);
      else children.set(entry.ppid, [pid]);
    }
    let totalKb = 0;
    const queue = [...(children.get(process.pid) ?? [])];
    const seen = new Set<number>();
    while (queue.length > 0) {
      const pid = queue.pop()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      totalKb += entries.get(pid)?.rssKb ?? 0;
      queue.push(...(children.get(pid) ?? []));
    }
    return Math.round(own / MIB + totalKb / 1024);
  } catch {
    return Math.round(own / MIB);
  }
}
