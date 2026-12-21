// Measures what N persistent Chromium browsers cost in memory and CPU when opened exactly like the worker opens them
// (src/worker/browser.ts: launchPersistentContext, headless, 1280x900 viewport, no downloads), one page each.
//   Linux (the VM): sums PSS from /proc/<pid>/smaps_rollup over each browser's whole process tree, so memory shared
//   between processes is counted once, and the CPU time the tree used during the settle time (/proc/<pid>/stat).
//   Windows (dev PC): sums private bytes of the whole tree with PowerShell; no CPU number.
// Prints one JSON line per count. Temporary profiles are deleted afterwards; real worker profiles are never touched.
// Usage: node scripts/measure-browser-memory.mjs <url> [counts=1,2,4] [settleSeconds=20]
// On the VM: PLAYWRIGHT_BROWSERS_PATH=/opt/meta-lister-platform/ms-playwright node scripts/measure-browser-memory.mjs about:blank 1,2,4,8
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { cpus, freemem, tmpdir, totalmem } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const USAGE = 'Usage: node scripts/measure-browser-memory.mjs <url> [counts=1,2,4] [settleSeconds=20]';
const MIB = 1024 * 1024;

function parseArgs(argv) {
  const [url, countsArg = '1,2,4', settleArg = '20'] = argv;
  const counts = countsArg.split(',').map((c) => Number(c));
  const settleSeconds = Number(settleArg);
  const ok =
    Boolean(url) &&
    counts.length > 0 &&
    counts.every((c) => Number.isInteger(c) && c >= 1 && c <= 16) &&
    Number.isFinite(settleSeconds) &&
    settleSeconds >= 0;
  if (!ok) {
    process.stderr.write(`${USAGE}\n  counts: whole numbers from 1 to 16, comma separated; settleSeconds: 0 or more\n`);
    process.exit(2);
  }
  return { url, counts, settleMs: settleSeconds * 1000 };
}

function windowsTree(marker) {
  const ps =
    '$all = Get-CimInstance Win32_Process; ' +
    '$ids = [System.Collections.Generic.HashSet[int]]::new(); ' +
    `$all | Where-Object { $_.CommandLine -like '*${marker}*' } | ForEach-Object { [void]$ids.Add([int]$_.ProcessId) }; ` +
    'do { $before = $ids.Count; $all | Where-Object { $ids.Contains([int]$_.ParentProcessId) } | ForEach-Object { [void]$ids.Add([int]$_.ProcessId) } } while ($ids.Count -gt $before); ' +
    '$p = $all | Where-Object { $ids.Contains([int]$_.ProcessId) }; ' +
    "'{0},{1},{2}' -f @($p).Count, ($p | Measure-Object WorkingSetSize -Sum).Sum, ($p | Measure-Object PrivatePageCount -Sum).Sum";
  const [n, ws, priv] = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim().split(',').map(Number);
  return { processes: n, rss_mib: Math.round(ws / MIB), pss_mib: null, private_mib: Math.round(priv / MIB), measure: 'private' };
}

/** Linux: every process whose command line holds the marker (the browsers), plus all their children. */
function linuxTreeIds(marker) {
  const procs = new Map();
  for (const pid of readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    try {
      const ppid = Number(/^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0);
      procs.set(Number(pid), { ppid, cmd: readFileSync(`/proc/${pid}/cmdline`, 'utf8') });
    } catch {
      // the process exited while we looked
    }
  }
  const ids = new Set([...procs].filter(([, p]) => p.cmd.includes(marker)).map(([pid]) => pid));
  let before;
  do {
    before = ids.size;
    for (const [pid, p] of procs) if (ids.has(p.ppid)) ids.add(pid);
  } while (ids.size > before);
  return ids;
}

/** Linux: CPU time these processes used so far, in clock ticks (utime + stime: fields 14 and 15 of /proc/<pid>/stat). */
function linuxCpuTicks(ids) {
  let ticks = 0;
  for (const pid of ids) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // Field 2 (the process name) is in parentheses and may hold spaces; the list after it starts at field 3.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      ticks += Number(fields[11]) + Number(fields[12]);
    } catch {
      // exited
    }
  }
  return ticks;
}

function clockTicksPerSecond() {
  try {
    return Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim()) || 100;
  } catch {
    return 100;
  }
}

function linuxTree(ids) {
  let n = 0;
  let rssKib = 0;
  let pssKib = 0;
  for (const pid of ids) {
    try {
      const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
      rssKib += Number(/^Rss:\s+(\d+) kB/m.exec(rollup)?.[1] ?? 0);
      pssKib += Number(/^Pss:\s+(\d+) kB/m.exec(rollup)?.[1] ?? 0);
      n++;
    } catch {
      // exited, or not ours to read
    }
  }
  return { processes: n, rss_mib: Math.round(rssKib / 1024), pss_mib: Math.round(pssKib / 1024), private_mib: null, measure: 'pss' };
}

const { url, counts, settleMs } = parseArgs(process.argv.slice(2));
const linux = process.platform !== 'win32';
const ticksPerSecond = linux ? clockTicksPerSecond() : 0;
for (const count of counts) {
  const root = mkdtempSync(path.join(tmpdir(), 'meta-lister-membench-'));
  const marker = path.basename(root);
  const contexts = [];
  let launchMs = 0;
  try {
    for (let i = 0; i < count; i++) {
      const started = performance.now();
      const context = await chromium.launchPersistentContext(path.join(root, `acc${i}`), { headless: true, viewport: { width: 1280, height: 900 }, acceptDownloads: false });
      launchMs += performance.now() - started;
      contexts.push(context);
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch((err) => process.stderr.write(`load error: ${err.message}\n`));
    }
    const measureCpu = linux && settleMs > 0;
    const cpuBefore = measureCpu ? linuxCpuTicks(linuxTreeIds(marker)) : 0;
    const settleStarted = performance.now();
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    const settledSeconds = (performance.now() - settleStarted) / 1000;
    const ids = linux ? linuxTreeIds(marker) : null;
    const mem = linux ? linuxTree(ids) : windowsTree(marker);
    // Share of ALL the machine's CPU threads that the N browsers used while they sat on the page. A process that ended
    // during the window drops out, so this can read a little low; it is never below 0.
    const idleCpuPct = measureCpu
      ? Math.max(0, Math.round(((linuxCpuTicks(ids) - cpuBefore) / ticksPerSecond / settledSeconds / cpus().length) * 1000) / 10)
      : null;
    const total = mem.pss_mib ?? mem.private_mib ?? mem.rss_mib;
    process.stdout.write(
      `${JSON.stringify({
        url,
        browsers: count,
        ...mem,
        per_browser_mib: Math.round(total / count),
        avg_launch_ms: Math.round(launchMs / count),
        idle_cpu_pct: idleCpuPct,
        host_total_mib: Math.round(totalmem() / MIB),
        host_free_mib: Math.round(freemem() / MIB),
      })}\n`,
    );
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
