// Cycle 2 M8: measures the headed browser runtime (one Xvfb per account + pinned headed Chromium) against the T1-T7
// thresholds and compares the ADR-03 topologies. Temporary profiles only; nothing real is touched.
// Imports the COMPILED modules, so run `npm run build` first. Linux only (Xvfb, /proc, PSS); elsewhere it exits with NOT_LINUX.
// Usage: node scripts/measure-headed-browser.mjs --accounts 1,2 [--warmup 10] [--settle 60] [--fixture local] [--out <dir>] [--no-info]
//   --out <dir>      write perf.md into this directory instead of 00_COMMAND_CENTER/evidence/<date>-cycle2-headed/.
//   --no-info        skip the informational 3-4 account runs (keeps a run on a big host bounded to the requested counts).
//   --fixture local  starts the owned TestMarket on 127.0.0.1 and loads its login page (no network beyond localhost);
//                    without it each account loads about:blank.
// Output: one JSON line per measurement on stdout, and E/perf.md under 00_COMMAND_CENTER/evidence/<date>-cycle2-headed/.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { measureAccountId, measureAccountIds } from './lib/measure-ids.mjs';
import { watchPageLoss } from './lib/measure-watch.mjs';

if (process.platform !== 'linux') {
  process.stderr.write(`NOT_LINUX: measure-headed-browser needs Linux (Xvfb, /proc, smaps_rollup); this host is ${process.platform}. Nothing was run.\n`);
  process.exit(3);
}

const USAGE = 'Usage: node scripts/measure-headed-browser.mjs --accounts 1,2 [--warmup 10] [--settle 60] [--fixture local] [--out <dir>] [--no-info]';
const MIB = 1024 * 1024;
const T = {
  T1: { p50: 1, max: 3 }, // s
  T2: { p50: 5, max: 15 }, // s
  T3: 450, // MiB PSS per account (browser + Xvfb)
  T4: { totalMiB: 1024, availMiB: 4096 },
  T5: 5, // % of one core per account
  T6: 20, // s
  T7: 0, // processes left
  ADR03_XVFB_PSS_MIB: 64,
};

function parseArgs(argv) {
  const o = { accounts: [1, 2], warmup: 10, settle: 60, fixture: null, out: null, noInfo: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--accounts') o.accounts = String(argv[++i] ?? '').split(',').map(Number);
    else if (a === '--warmup') o.warmup = Number(argv[++i]);
    else if (a === '--settle') o.settle = Number(argv[++i]);
    else if (a === '--fixture') o.fixture = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--no-info') o.noInfo = true;
    else {
      process.stderr.write(`unknown argument ${a}\n${USAGE}\n`);
      process.exit(2);
    }
  }
  const ok =
    o.accounts.length > 0 &&
    o.accounts.every((n) => Number.isInteger(n) && n >= 1 && n <= 4) &&
    Number.isFinite(o.warmup) &&
    o.warmup >= 0 &&
    Number.isFinite(o.settle) &&
    o.settle > 0 &&
    (o.fixture === null || o.fixture === 'local') &&
    (o.out === null || (typeof o.out === 'string' && o.out !== '' && !o.out.startsWith('--')));
  if (!ok) {
    process.stderr.write(`${USAGE}\n  accounts: whole numbers 1-4; warmup: seconds >= 0; settle: seconds > 0; fixture: local; out: a directory; no-info: flag\n`);
    process.exit(2);
  }
  return o;
}
const args = parseArgs(process.argv.slice(2));

const distFile = (rel) => pathToFileURL(path.resolve('dist', rel)).href;
if (!existsSync(path.resolve('dist', 'worker', 'browser.js'))) {
  process.stderr.write('dist/ is missing: run `npm run build` first.\n');
  process.exit(2);
}
const { XvfbDisplayProvider, encodeWildXauthority } = await import(distFile('infrastructure/runtime/xvfb_provider.js'));
const { BrowserSupervisor } = await import(distFile('worker/browser.js'));
const { UnsafeDevelopmentProfileGuard } = await import(distFile('worker/profile_guard.js'));
const { chromium } = await import('playwright');
const { isSafeId } = await import(distFile('shared/ids.js'));
// Every id this run will use must pass the same guard BrowserSupervisor applies, before any Xvfb or Chromium starts.
{
  const bad = measureAccountIds(Math.max(...args.accounts, 4)).filter((id) => !isSafeId(id));
  if (bad.length > 0) {
    process.stdout.write(`${JSON.stringify({ test: 'error', message: `measure account ids fail isSafeId: ${bad.join(', ')}` })}\n`);
    process.exit(4);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const line = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const results = []; // for perf.md
function record(test, threshold, actual, pass, extra = {}) {
  const row = { test, threshold, actual, result: pass === null ? 'INFO' : pass ? 'PASS' : 'FAIL', ...extra };
  results.push(row);
  line(row);
}
let failed = false;
/**
 * A page that did not load, or was lost (renderer crash, page or browser close), is a functional failure, not measurement noise: it becomes an
 * error record on stdout, where the CI smoke checker (scripts/check-measure-smoke.mjs) reads it, and fails the run.
 */
function loadFailed(where, err) {
  failed = true;
  line({ test: 'error', message: `${where}: ${String(err?.message ?? err).split('\n')[0].slice(0, 300)}` });
}
/**
 * Reports the loss of this page (renderer crash, page close, or browser context close: a browser main-process exit) as
 * an error record until the returned function is called (before a deliberate kill or teardown).
 */
function watchCrash(page, where) {
  return watchPageLoss(page, (reason) => loadFailed(where, new Error(reason)));
}
/** The only page load in this script. True when the page loaded; a failure is reported, never swallowed. */
async function load(page, where, timeout) {
  try {
    await page.goto(loadUrl, { waitUntil: 'domcontentloaded', timeout });
    return true;
  } catch (e) {
    loadFailed(`page load failed (${where})`, e);
    return false;
  }
}
const pct = (arr, p) => {
  const s = [...arr].sort((a, b) => a - b);
  return s.length === 0 ? NaN : s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const r1 = (n) => Math.round(n * 10) / 10;

// ---- /proc helpers (modelled on scripts/measure-browser-memory.mjs) -----------------------------------------------
const clk = (() => {
  try {
    return Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim()) || 100;
  } catch {
    return 100;
  }
})();

function snapshotProcs() {
  const procs = new Map();
  for (const pid of readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    try {
      const ppid = Number(/^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0);
      procs.set(Number(pid), { ppid, cmd: readFileSync(`/proc/${pid}/cmdline`, 'utf8') });
    } catch {
      /* exited */
    }
  }
  return procs;
}
/** Every process whose command line holds the marker, plus all their descendants. */
function linuxTreeIds(marker, extraPids = []) {
  const procs = snapshotProcs();
  const ids = new Set([...procs].filter(([, p]) => p.cmd.includes(marker)).map(([pid]) => pid));
  for (const p of extraPids) if (procs.has(p)) ids.add(p);
  let before;
  do {
    before = ids.size;
    for (const [pid, p] of procs) if (ids.has(p.ppid)) ids.add(pid);
  } while (ids.size > before);
  return ids;
}
function cpuTicks(ids) {
  let t = 0;
  for (const pid of ids) {
    try {
      const f = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rest = f.slice(f.lastIndexOf(')') + 2).split(' ');
      t += Number(rest[11]) + Number(rest[12]);
    } catch {
      /* exited */
    }
  }
  return t;
}
/**
 * PSS of these processes in MiB. A process that exited is skipped; one that still runs but whose smaps_rollup cannot be
 * read (permissions, hidepid, no Pss line) would silently lower the total, so it is counted in tally.unreadable and the
 * thresholds that use the total fail when that count is above zero.
 */
function pssMiB(ids, tally) {
  let kib = 0;
  for (const pid of ids) {
    let v;
    try {
      v = /^Pss:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))?.[1];
    } catch {
      /* exited or unreadable: told apart below */
    }
    if (v !== undefined) kib += Number(v);
    else if (tally && existsSync(`/proc/${pid}`)) tally.unreadable += 1;
  }
  return kib / 1024;
}
const memAvailMiB = () => Number(/^MemAvailable:\s+(\d+) kB/m.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1] ?? 0) / 1024;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** cgroup v2 memory.peak and cpu.stat of our own cgroup, when we run inside a systemd scope/service. */
function cgroupStats() {
  try {
    const rel = /^0::(.*)$/m.exec(readFileSync('/proc/self/cgroup', 'utf8'))?.[1];
    if (!rel || rel === '/') return null;
    const dir = path.join('/sys/fs/cgroup', rel);
    const peak = existsSync(path.join(dir, 'memory.peak')) ? Number(readFileSync(path.join(dir, 'memory.peak'), 'utf8')) : null;
    const cpu = existsSync(path.join(dir, 'cpu.stat')) ? readFileSync(path.join(dir, 'cpu.stat'), 'utf8') : '';
    return { cgroup: rel, memory_peak_mib: peak === null ? null : r1(peak / MIB), cpu_usage_usec: Number(/^usage_usec (\d+)/m.exec(cpu)?.[1] ?? NaN) };
  } catch {
    return null;
  }
}

// ---- fixture -----------------------------------------------------------------------------------------------------
let fixture = null;
let loadUrl = 'about:blank';
if (args.fixture === 'local') {
  const { createTestmarketServer } = await import(distFile('testmarket/server.js'));
  fixture = await createTestmarketServer({ controlToken: 'measure-only', host: '127.0.0.1', port: 0 });
  loadUrl = `${fixture.url}/login`;
}

// ---- topology (ii): one Xvfb per account, via the production provider and supervisor ------------------------------
function newRoot(tag) {
  const root = mkdtempSync(path.join(tmpdir(), `dreidas-headed-measure-${tag}-`));
  const runtimeDir = path.join(root, 'run');
  mkdirSync(runtimeDir, { mode: 0o700 });
  return { root, runtimeDir, profiles: path.join(root, 'profiles'), marker: path.basename(root) };
}
function newSupervisor(env) {
  const provider = new XvfbDisplayProvider({ runtimeDir: env.runtimeDir });
  const sup = new BrowserSupervisor(env.profiles, {
    headless: false,
    mode: 'headed',
    display: provider,
    guard: new UnsafeDevelopmentProfileGuard(),
    monitorMs: 500,
    closeTimeoutMs: 15_000,
    killAfterMs: 3_000,
    // One identity record per headed launch: install-worker's headed self-check (docs/ops/HEADED_WORKER.md) reads it.
    onIdentity: (r) =>
      line({
        test: 'identity',
        account_id: r.account_id,
        mode: r.mode,
        headless: r.headless,
        display: r.display,
        executable: r.executable_path,
        argv_headless: r.argv_redacted.some((a) => a.startsWith('--headless')),
        argv_remote_debugging_port: r.argv_redacted.some((a) => a.startsWith('--remote-debugging-port')),
      }),
  });
  return { provider, sup };
}
async function openAll(sup, ids, timings, unwatch) {
  for (const id of ids) {
    const t0 = now();
    const page = await sup.page(id);
    unwatch.set(id, watchCrash(page, `page lost (${id})`));
    await load(page, `openAll ${id}`, 60_000);
    timings.push((now() - t0) / 1000);
  }
}
async function settle(seconds) {
  await sleep(seconds * 1000);
}

/** One measured run of N accounts in topology (ii). Returns per-account PSS/CPU and the live Xvfb pids. */
async function perAccountRun(n) {
  const env = newRoot(`ii-${n}`);
  const { provider, sup } = newSupervisor(env);
  const ids = measureAccountIds(n);
  // BrowserSupervisor opens only profiles that already exist (enrollment creates them): provision each one as the worker tests do.
  for (const id of ids) mkdirSync(path.join(env.profiles, id), { recursive: true, mode: 0o700 });
  const readyTimes = [];
  const out = { n, readyTimes };
  const unwatch = new Map(); // account id -> stops that page's crash report
  const unwatchAll = () => {
    for (const stop of unwatch.values()) stop();
    unwatch.clear();
  };
  try {
    await openAll(sup, ids, readyTimes, unwatch);
    const act = provider.active();
    out.xvfbPids = Object.fromEntries(act.map((a) => [a.accountId, a.serverPid]));
    const treeFor = (id) => linuxTreeIds(path.join(env.profiles, id), [out.xvfbPids[id]].filter(Boolean));
    // Warm-up: start-up work (first paint, GPU and network service start) ends before the idle CPU baseline is taken.
    await settle(args.warmup);
    const before = Object.fromEntries(ids.map((id) => [id, cpuTicks(treeFor(id))]));
    const t0 = now();
    await settle(args.settle);
    const secs = (now() - t0) / 1000;
    out.perAccount = ids.map((id) => {
      const tree = treeFor(id);
      const tally = { unreadable: 0 };
      const xvfb = out.xvfbPids[id] ? pssMiB(new Set([out.xvfbPids[id]]), tally) : NaN;
      return {
        id,
        pss_mib: r1(pssMiB(tree, tally)),
        xvfb_pss_mib: r1(xvfb),
        pss_unreadable: tally.unreadable,
        cpu_pct_of_core: r1(Math.max(0, ((cpuTicks(tree) - before[id]) / clk / secs) * 100)),
      };
    });
    out.totalPss = r1(out.perAccount.reduce((a, b) => a + b.pss_mib, 0));
    out.memAvail = r1(memAvailMiB());

    // T6: SIGKILL account 1's Xvfb, then time until a browser is ready for it again.
    // A failed relaunch load leaves `recovered` null, which the T6 record and the CI checker treat as no recovery.
    const victim = ids[0];
    const oldPid = out.xvfbPids[victim];
    unwatch.get(victim)?.(); // the kill below ends this browser on purpose: not a crash to report
    unwatch.delete(victim);
    const k0 = now();
    process.kill(oldPid, 'SIGKILL');
    let recovered = null;
    while ((now() - k0) / 1000 < 60) {
      try {
        const page = await sup.page(victim);
        const lease = provider.active().find((a) => a.accountId === victim);
        if (lease && lease.serverPid !== oldPid) {
          unwatch.set(victim, watchCrash(page, `page lost (T6 relaunch ${victim})`));
          if (await load(page, `T6 relaunch ${victim}`, 30_000)) recovered = (now() - k0) / 1000;
          break;
        }
      } catch {
        /* fenced or relaunching: retry */
      }
      await sleep(250);
    }
    out.recoverySeconds = recovered;

    // T7: clean teardown.
    const seenXvfb = provider.active().map((a) => a.serverPid);
    unwatchAll(); // teardown closes every page: not a crash
    await sup.closeAll();
    await sleep(10_000);
    const left = [...linuxTreeIds(env.marker)].length + seenXvfb.filter(alive).length;
    out.leftProcesses = left;
  } finally {
    unwatchAll();
    await sup.closeAll().catch(() => undefined);
    rmSync(env.root, { recursive: true, force: true });
  }
  return out;
}

// ---- topology (i): ONE shared Xvfb, only here (never in product code) ---------------------------------------------
// Cookie-authenticated like the product's displays: no client without the 0600 Xauthority file can connect.
function startSharedXvfb(xauthPath) {
  return new Promise((resolve, reject) => {
    const child = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp', '-nolisten', 'local', '-auth', xauthPath, '-noreset'], {
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    });
    let buf = '';
    const t0 = now();
    const timer = setTimeout(() => reject(new Error('shared Xvfb did not report a display')), 15_000);
    child.once('error', reject);
    child.stdio[3].on('data', (d) => {
      buf += d.toString();
      if (buf.includes('\n')) {
        clearTimeout(timer);
        resolve({ child, display: `:${buf.trim()}`, readySeconds: (now() - t0) / 1000 });
      }
    });
  });
}
async function sharedRun(n) {
  const env = newRoot(`i-${n}`);
  const xauthPath = path.join(env.root, 'shared.xauth');
  writeFileSync(xauthPath, encodeWildXauthority(randomBytes(16)), { mode: 0o600, flag: 'wx' });
  const shared = await startSharedXvfb(xauthPath);
  const contexts = [];
  const readyTimes = [];
  const unwatchShared = [];
  try {
    for (let i = 0; i < n; i++) {
      const t0 = now();
      const ctx = await chromium.launchPersistentContext(path.join(env.profiles, measureAccountId(i + 1)), {
        headless: false,
        viewport: { width: 1280, height: 900 },
        acceptDownloads: false,
        env: { ...process.env, DISPLAY: shared.display, XAUTHORITY: xauthPath },
      });
      contexts.push(ctx);
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      unwatchShared.push(watchCrash(page, `page lost (shared ${i + 1})`));
      await load(page, `shared run ${i + 1}`, 60_000);
      readyTimes.push((now() - t0) / 1000);
    }
    const ids = () => linuxTreeIds(env.marker);
    const xvfbPid = new Set([shared.child.pid]);
    await settle(args.warmup);
    // The shared Xvfb is in both readings: leaving it out of the baseline counted its whole lifetime as idle CPU.
    const before = cpuTicks(ids()) + cpuTicks(xvfbPid);
    const t0 = now();
    await settle(args.settle);
    const secs = (now() - t0) / 1000;
    const tally = { unreadable: 0 };
    const browsers = pssMiB(ids(), tally);
    const xvfb = pssMiB(xvfbPid, tally);
    const cpu = Math.max(0, ((cpuTicks(ids()) + cpuTicks(xvfbPid) - before) / clk / secs) * 100);
    return { n, readyTimes, xvfbReady: shared.readySeconds, totalPss: r1(browsers + xvfb), xvfbPss: r1(xvfb), pssUnreadable: tally.unreadable, cpuTotalPct: r1(cpu) };
  } finally {
    for (const stop of unwatchShared) stop(); // teardown closes every page: not a crash
    await Promise.all(contexts.map((c) => c.close().catch(() => undefined)));
    shared.child.kill('SIGKILL');
    rmSync(env.root, { recursive: true, force: true });
  }
}

// ---- T1: Xvfb ready time (provider acquire = spawn + display number + authenticated handshake) -------------------
async function measureT1(samples = 5) {
  const env = newRoot('t1');
  const provider = new XvfbDisplayProvider({ runtimeDir: env.runtimeDir });
  const times = [];
  try {
    for (let i = 0; i < samples; i++) {
      const t0 = now();
      const lease = await provider.acquire(`t1-${i}`);
      times.push((now() - t0) / 1000);
      await lease.release();
    }
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
  return times;
}

// ---- main --------------------------------------------------------------------------------------------------------
const note = (pass) => {
  if (pass === false) failed = true;
  return pass;
};
// Fonts fontconfig can see (headed Chromium renders blank text with none): recorded, not a threshold.
function fontCount() {
  try {
    return execFileSync('fc-list', [], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter(Boolean).length;
  } catch {
    return null;
  }
}
const meta = { host: process.platform, cpus: cpus().length, mem_available_mib: r1(memAvailMiB()), fonts: fontCount(), warmup_seconds: args.warmup, settle_seconds: args.settle, fixture: args.fixture ?? 'none', load_url: loadUrl };
line({ test: 'meta', ...meta });
let allReady = [];
let lastN2 = null;
try {
  const t1 = await measureT1();
  record('T1 Xvfb ready', `p50 <= ${T.T1.p50} s, max <= ${T.T1.max} s`, { p50_s: r1(pct(t1, 50)), max_s: r1(Math.max(...t1)), samples: t1.length }, note(pct(t1, 50) <= T.T1.p50 && Math.max(...t1) <= T.T1.max));

  for (const n of args.accounts) {
    const run = await perAccountRun(n);
    allReady = allReady.concat(run.readyTimes);
    const worst = Math.max(...run.perAccount.map((a) => a.pss_mib));
    // A live process whose PSS could not be read makes the total an undercount: the PSS thresholds fail closed on it.
    const unreadable = run.perAccount.reduce((a, b) => a + b.pss_unreadable, 0);
    record(`T3 idle PSS per account (n=${n})`, `<= ${T.T3} MiB (browser + Xvfb), every live process read`, { worst_mib: worst, pss_unreadable: unreadable, per_account: run.perAccount.map((a) => ({ id: a.id, pss_mib: a.pss_mib, xvfb_pss_mib: a.xvfb_pss_mib })) }, note(worst <= T.T3 && unreadable === 0));
    record(`T5 idle CPU per account (n=${n})`, `<= ${T.T5} % of one core`, { worst_pct: Math.max(...run.perAccount.map((a) => a.cpu_pct_of_core)), per_account: run.perAccount.map((a) => a.cpu_pct_of_core) }, note(Math.max(...run.perAccount.map((a) => a.cpu_pct_of_core)) <= T.T5));
    if (n === 2) {
      lastN2 = run;
      record('T4 two accounts total', `total PSS <= ${T.T4.totalMiB} MiB and MemAvailable >= ${T.T4.availMiB} MiB`, { total_pss_mib: run.totalPss, pss_unreadable: unreadable, mem_available_mib: run.memAvail }, note(run.totalPss <= T.T4.totalMiB && run.memAvail >= T.T4.availMiB && unreadable === 0));
    }
    record(`T6 display recovery (n=${n})`, `<= ${T.T6} s from Xvfb SIGKILL to browser ready`, { seconds: run.recoverySeconds === null ? null : r1(run.recoverySeconds) }, note(run.recoverySeconds !== null && run.recoverySeconds <= T.T6));
    record(`T7 clean teardown (n=${n})`, `${T.T7} processes left 10 s after stop`, { left: run.leftProcesses }, note(run.leftProcesses === T.T7));
  }
  record('T2 headed browser ready', `p50 <= ${T.T2.p50} s, max <= ${T.T2.max} s`, { p50_s: r1(pct(allReady, 50)), max_s: r1(Math.max(...allReady)), samples: allReady.length }, note(pct(allReady, 50) <= T.T2.p50 && Math.max(...allReady) <= T.T2.max));

  // 3-4 accounts only with enough headroom left after T4.
  const after = memAvailMiB();
  if (args.accounts.some((n) => n > 2)) {
    // already measured above when requested
  } else if (args.noInfo) {
    record('INFO 3-4 accounts', 'skipped by --no-info', { ran: false }, null);
  } else if (lastN2 && after >= 6 * 1024) {
    for (const n of [3, 4]) {
      const run = await perAccountRun(n);
      record(`INFO PSS with ${n} accounts`, 'informational (MemAvailable >= 6 GiB after T4)', { total_pss_mib: run.totalPss, per_account: run.perAccount.map((a) => a.pss_mib) }, null);
    }
  } else {
    record('INFO 3-4 accounts', 'only when MemAvailable >= 6 GiB after T4', { mem_available_mib: r1(after), ran: false }, null);
  }

  // ADR-03 topology comparison at n = 2 (or the largest requested count).
  const nCmp = args.accounts.includes(2) ? 2 : Math.max(...args.accounts);
  const per = lastN2 && nCmp === 2 ? lastN2 : await perAccountRun(nCmp);
  const sharedRes = await sharedRun(nCmp);
  const xvfbPssPerInstance = Math.max(...per.perAccount.map((a) => a.xvfb_pss_mib));
  const adrUnreadable = per.perAccount.reduce((a, b) => a + b.pss_unreadable, 0) + sharedRes.pssUnreadable;
  const adr = {
    accounts: nCmp,
    pss_unreadable: adrUnreadable,
    shared_xvfb: { total_pss_mib: sharedRes.totalPss, xvfb_pss_mib: sharedRes.xvfbPss, cpu_total_pct_of_core: sharedRes.cpuTotalPct, xvfb_ready_s: r1(sharedRes.xvfbReady), browser_ready_s: sharedRes.readyTimes.map(r1) },
    xvfb_per_account: { total_pss_mib: per.totalPss, xvfb_pss_per_instance_mib: xvfbPssPerInstance, cpu_pct_of_core_per_account: per.perAccount.map((a) => a.cpu_pct_of_core), browser_ready_s: per.readyTimes.map(r1) },
    reversal_condition: `Xvfb PSS per instance > ${T.ADR03_XVFB_PSS_MIB} MiB`,
  };
  record('ADR-03 topology comparison', `reverse the per-account choice only if Xvfb PSS per instance > ${T.ADR03_XVFB_PSS_MIB} MiB`, adr, note(xvfbPssPerInstance <= T.ADR03_XVFB_PSS_MIB && adrUnreadable === 0));
} catch (err) {
  failed = true;
  line({ test: 'error', message: String(err?.message ?? err) });
} finally {
  await fixture?.close().catch(() => undefined);
}

const cg = cgroupStats();
line({ test: 'cgroup', ...(cg ?? { available: false, note: 'not inside a systemd scope; run under systemd-run --scope for memory.peak and cpu.stat' }) });

const day = new Date().toISOString().slice(0, 10);
const dir = args.out ? path.resolve(args.out) : path.resolve('00_COMMAND_CENTER', 'evidence', `${day}-cycle2-headed`);
mkdirSync(dir, { recursive: true });
const md = [
  `# Cycle 2 headed browser measurements (${new Date().toISOString()})`,
  '',
  `Host: linux, ${meta.cpus} CPUs, MemAvailable at start ${meta.mem_available_mib} MiB. Warm-up ${args.warmup} s, then settle ${args.settle} s. Fixture: ${meta.fixture}. TestMarket / about:blank only; temporary profiles.`,
  '',
  '| Test | Threshold | Actual | Result |',
  '| --- | --- | --- | --- |',
  ...results.map((r) => `| ${r.test} | ${r.threshold} | \`${JSON.stringify(r.actual)}\` | ${r.result} |`),
  '',
  cg ? `cgroup ${cg.cgroup}: memory.peak ${cg.memory_peak_mib} MiB, cpu usage ${cg.cpu_usage_usec} usec.` : 'cgroup memory.peak / cpu.stat: not available (not run inside a systemd scope).',
  '',
  `Overall: ${failed ? 'FAIL' : 'PASS'}`,
  '',
].join('\n');
writeFileSync(path.join(dir, 'perf.md'), md);
line({ test: 'summary', overall: failed ? 'FAIL' : 'PASS', perf_md: path.join(dir, 'perf.md') });
process.exit(failed ? 1 : 0);
