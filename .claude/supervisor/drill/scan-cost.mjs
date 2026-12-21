#!/usr/bin/env node
// Scan-cost drill (task dev-64; docs/dev/SUPERVISOR.md, "The scan helper and its cost"): what the process ownership
// scans cost inside the real supervisor loop. For each mode it builds a disposable scratch repo with a local bare remote,
// seeds one task (a runner issue in the fake gh, test/fixtures/devflow/fake-gh.mjs: the scratch repo has no GitHub) and
// runs Engine.loop in this process as `supervisor.mjs run --until-idle` does, with the fake CLI
// (test/fixtures/fake-claude.mjs; nothing is contacted, nothing is pushed outside the scratch folder):
//   on   processCleanup and processScanSeconds at their defaults (production: a scan on every tick)
//   off  processCleanup false
// The builder session starts a background shell with a grandchild (the fake CLI's `detach`), runs --hold-sec seconds
// (a status line every second), commits and ends; the reviewer, qa and the submit (PR ready) follow. Every tick and tick
// phase is timed, every table read the scanner makes, the longest event-loop delay in each tick period and this
// process's CPU. Never run by the tests (it takes minutes).
//
//   node .claude/supervisor/drill/scan-cost.mjs [--modes off,on] [--hold-sec 120] [--tick-ms 5000] [--dir <empty dir>] [--keep]
//
// Exit 0 when every mode ended with its task submitted (SUBMITTED: PR ready; the drill does not merge) and no scan helper or recorded process running, mode on also
// left none of the session's background processes, and none of them still runs after the drill's own clean-up; 1
// otherwise. Cleanup off leaves the background shell's wait and the grandchild (on Windows the shell itself ended with
// the session). The drill then writes the release file, which ends the wait (and the shell, where it still runs), and
// kills the grandchild by the pid in its pid file and its creation time. Nothing is killed because of its command line:
// that only counts what is left.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUP = path.resolve(HERE, '..');
const ROOT = path.resolve(SUP, '..', '..');
const CLI = path.join(SUP, 'supervisor.mjs');
const FAKE_CLAUDE = path.join(ROOT, 'test', 'fixtures', 'fake-claude.mjs');
const FAKE_GH = path.join(ROOT, 'test', 'fixtures', 'devflow', 'fake-gh.mjs');
const SEED = path.join(ROOT, 'test', 'fixtures', 'devflow', 'seed-runner-tasks.mjs');
const TASK = 'scan-cost';

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) throw new Error(`unexpected argument ${argv[i]}`);
    out[argv[i].slice(2)] = argv[i + 1] === undefined || argv[i + 1].startsWith('--') ? true : argv[++i];
  }
  return out;
}
const a = args(process.argv.slice(2));
const MODES = String(a.modes ?? 'off,on').split(',').map((s) => s.trim()).filter(Boolean);
const HOLD_MS = Number(a['hold-sec'] ?? 120) * 1000;
const TICK = Number(a['tick-ms'] ?? 5000);
if (!MODES.length || MODES.some((m) => m !== 'on' && m !== 'off')) throw new Error('--modes takes on and off, comma-separated');
if (!(HOLD_MS > 0) || !(TICK > 0)) throw new Error('--hold-sec and --tick-ms take positive numbers');
if (!existsSync(FAKE_CLAUDE)) throw new Error(`${FAKE_CLAUDE} is missing: run the drill from a checkout of this repo`);
if (a.dir) mkdirSync(path.resolve(a.dir), { recursive: true });
const DIR = a.dir ? path.resolve(a.dir) : mkdtempSync(path.join(tmpdir(), 'scan-cost-'));

// No session variables reach the CLI and the sessions (the drill may run inside a supervised session).
for (const k of Object.keys(process.env)) if (/^CLAUDE_(PROGRAM|SUPERVISED)_/i.test(k) || k.startsWith('FAKE_') || k.startsWith('DEVFLOW_FAKE_')) delete process.env[k];

const lib = (f) => import(pathToFileURL(path.join(SUP, 'lib', f)).href);
const { Engine } = await lib('engine.mjs');
const { loadConfig } = await lib('config.mjs');
const { openStore } = await lib('db.mjs');
const { acquireLock, releaseLock } = await lib('lock.mjs');
const { killIdentified, processTableSync, sameStart } = await lib('owned.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r1 = (x) => (x == null || Number.isNaN(x) ? 'n/a' : String(Math.round(x * 10) / 10));
const median = (xs) => {
  const s = [...xs].sort((p, q) => p - q);
  const n = s.length;
  return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN;
};
const stat = (xs) => (xs.length ? `min ${r1(Math.min(...xs))} / median ${r1(median(xs))} / max ${r1(Math.max(...xs))} ms (${xs.length})` : 'none');
const say = (s) => process.stdout.write(`${s}\n`);

function git(cwd, ...g) {
  const r = spawnSync('git', g, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${g.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}
function cli(repo, state, ...c) {
  const r = spawnSync(process.execPath, [CLI, ...c, '--state-dir', state], { cwd: repo, encoding: 'utf8', env: process.env, windowsHide: true });
  if (r.status !== 0) throw new Error(`supervisor ${c.join(' ')} exited ${r.status}: ${r.stderr}`);
}

/** The scratch repo (main on a local bare remote), the scenario, the fake gh state and the supervisor state. */
function scratch(mode) {
  const base = mkdtempSync(path.join(DIR, `${mode}-`));
  const remote = path.join(base, 'remote.git');
  const repo = path.join(base, 'repo');
  const state = path.join(base, 'state');
  git(base, 'init', '-q', '--bare', '-b', 'main', remote);
  git(remote, 'config', 'core.longpaths', 'true');
  git(base, 'init', '-q', '-b', 'main', repo);
  for (const [k, v] of [['user.name', 'scan-cost-drill'], ['user.email', 'drill@test.invalid'], ['core.autocrlf', 'false'], ['core.longpaths', 'true']]) git(repo, 'config', k, v);
  writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
  writeFileSync(path.join(repo, 'README.md'), 'scan-cost drill scratch repo\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'main:main');
  const scenario = path.join(base, 'scenario.json');
  writeFileSync(scenario, JSON.stringify({ '*/builder': { detach: { pidFile: 'grandchild.pid', release: 'release' }, holdFile: 'never', holdMs: HOLD_MS } }));
  Object.assign(process.env, {
    FAKE_CLAUDE_SCENARIO: scenario, FAKE_CLAUDE_LOG: path.join(base, 'claude.log'),
    DEVFLOW_FAKE_GH_STATE: path.join(base, 'gh.json'), DEVFLOW_FAKE_GH_LOG: path.join(base, 'gh.log'), DEVFLOW_FAKE_GH_LOGIN: 'founder-a-gh',
    DEVFLOW_FAKE_GH_REMOTE: remote,
  });
  const config = {
    repoRoot: repo, remote: 'origin', github: true, repo: 'drill/scratch', claimSettleMs: 1, ciPollSeconds: 1,
    claudeBin: [process.execPath, FAKE_CLAUDE], ghBin: [process.execPath, FAKE_GH], push: true,
    npmInstall: false, integrationChecks: [[process.execPath, '-e', 'process.exit(0)']], tickMs: TICK, stallMinutes: 10,
    coordinator: { enabled: false }, tempRoot: path.join(base, 't'),
    ...(mode === 'off' ? { processCleanup: false } : {}),
  };
  writeFileSync(path.join(base, 'config.input.json'), JSON.stringify(config, null, 2));
  cli(repo, state, 'init', '--config', path.join(base, 'config.input.json'));
  writeFileSync(path.join(base, 'tasks.json'), JSON.stringify([{ id: TASK, title: 'scan-cost drill' }]));
  // #311: the queue comes from GitHub issues; the drill seeds its task with the tests' seed fixture, backed by a runner
  // issue in the fake gh (the queue import leaves it unchanged)
  const seed = spawnSync(process.execPath, [SEED, state, path.join(base, 'tasks.json'), '--gh-state', path.join(base, 'gh.json')], { cwd: repo, encoding: 'utf8', env: process.env, windowsHide: true });
  if (seed.status !== 0) throw new Error(`seed-runner-tasks exited ${seed.status}: ${seed.stderr}`);
  return { base, repo, state };
}

/**
 * The grandchild's identity, or null: the pid its pid file names, alive in `table` with a creation time between the
 * mode's start and the file's write (1 s of slack each), so a process that took the pid over later is never it.
 */
function grandchild(base, table, modeStart) {
  const file = path.join(base, 'grandchild.pid');
  if (!existsSync(file)) return null;
  const pid = Number(readFileSync(file, 'utf8').trim());
  const startMs = Number.isInteger(pid) && pid > 4 ? table.get(pid)?.startMs : null;
  if (startMs == null || startMs < modeStart - 1000 || startMs > statSync(file).mtimeMs + 1000) return null;
  return { pid, startMs };
}

async function runMode(mode) {
  const modeStart = Date.now();
  const { base, state } = scratch(mode);
  const store = openStore(state);
  const cfg = loadConfig(state);
  const token = acquireLock(state, store, cfg);
  const engine = new Engine({ store, cfg, stateDir: state, token });
  const ticks = [];
  const reads = [];
  let cur = null;
  let phaseNow = null;
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  // the longest event-loop delay of each tick period (the tick and the sleep after it), read when the next tick starts
  const closePeriod = () => {
    if (ticks.length) ticks[ticks.length - 1].delayMax = delay.count ? delay.max / 1e6 : null;
    delay.reset();
  };
  const tick = engine.tick.bind(engine);
  engine.tick = async () => {
    closePeriod();
    cur = { start: performance.now(), open: engine.openRuns().length, phases: {} };
    try { await tick(); } finally {
      cur.ms = performance.now() - cur.start;
      ticks.push(cur);
      cur = null;
    }
  };
  const phase = engine.phase.bind(engine);
  engine.phase = async (name, fn) => {
    const t0 = performance.now();
    phaseNow = name;
    try { await phase(name, fn); } finally {
      if (cur) cur.phases[name] = performance.now() - t0;
      phaseNow = null;
    }
  };
  if (engine.procsOn) {
    const sc = engine.procScanner(); // the scanner loop() warms: every table read of the loop goes through it
    const read = sc.table.bind(sc);
    sc.table = async () => {
      const at = phaseNow;
      const t0 = performance.now();
      const r = await read();
      reads.push({ ms: performance.now() - t0, via: r.via, n: r.table.size, phase: at });
      return r;
    };
  }
  // a loop that never gets idle is stopped as `stop --now` would stop it
  const watchdog = setTimeout(() => { try { store.run('UPDATE supervisor SET stop_requested = 2 WHERE id = 1'); } catch { /* closed */ } }, HOLD_MS + 600_000);
  const loopStart = Date.now();
  const cpu0 = process.cpuUsage();
  let code = null;
  try {
    code = await engine.loop({ untilIdle: true, tickMs: TICK });
  } finally {
    clearTimeout(watchdog);
    closePeriod();
    delay.disable();
    releaseLock(state, store, token);
  }
  const wallMs = Date.now() - loopStart;
  const cpu = process.cpuUsage(cpu0);
  const cpuMs = (cpu.user + cpu.system) / 1000;
  const status = store.task(TASK)?.status ?? null;
  const runs = store.all('SELECT r.id, s.role, r.started_at, r.ended_at, r.classification FROM runs r JOIN steps s ON s.id = r.step_id ORDER BY r.id');
  const records = store.all('SELECT pid, start_ms, result FROM run_procs');
  const helpers = store.all("SELECT detail FROM events WHERE type = 'process_scan_helper' ORDER BY id").map((e) => JSON.parse(e.detail));
  const stopped = Boolean(store.get("SELECT 1 FROM events WHERE type = 'run_interrupted' LIMIT 1"));
  store.close();

  // what is still running: the helpers (they exit when closed), the recorded processes, and the session's background
  // processes (its shell, the shell's wait and the grandchild), counted by their command line, which names the scratch
  // folder
  const alive = (t, p) => sameStart(t.get(p.pid)?.startMs, p.startMs);
  const what = (r) => r.cmd.match(/--fake-(?:grandchild|wait)/)?.[0] ?? r.cmd.match(/[^\\/"\s]+\.exe\b/i)?.[0] ?? r.cmd.split(/\s/)[0];
  const background = (t) => [...t.values()].filter((r) => r.pid !== process.pid && r.startMs != null && r.startMs >= modeStart - 1000 && r.cmd?.includes(base))
    .map((r) => ({ pid: r.pid, what: what(r) }));
  let table = processTableSync().table;
  for (const end = Date.now() + 15_000; helpers.some((h) => alive(table, h)) && Date.now() < end;) {
    await sleep(250);
    table = processTableSync().table;
  }
  const helpersLeft = helpers.filter((h) => alive(table, h));
  const recordsLeft = records.map((r) => ({ pid: r.pid, startMs: r.start_ms })).filter((p) => alive(table, p));
  const strays = background(table);
  // the drill's clean-up kills only identities something recorded: a helper (its process_scan_helper event), a run's
  // record, and the grandchild (the pid in its pid file, started before it wrote that file). The release file ends the
  // shell's wait (and the shell, where it still runs).
  const killed = [];
  const kill = (p) => killed.push(...killIdentified([{ pid: p.pid, startMs: p.startMs }]));
  for (const p of [...helpersLeft, ...recordsLeft]) kill(p);
  writeFileSync(path.join(base, 'release'), '');
  const grand = grandchild(base, table, modeStart);
  if (grand) kill(grand);
  let left = background(processTableSync().table);
  for (const end = Date.now() + 10_000; left.length && Date.now() < end;) {
    await sleep(250);
    left = background(processTableSync().table);
  }
  if (!a.keep) {
    try { rmSync(base, { recursive: true, force: true }); } catch (err) { say(`(the scratch folder ${base} stays: ${err.message})`); }
  }

  const open = ticks.filter((t) => t.open > 0);
  const idle = ticks.filter((t) => t.open === 0);
  const periods = [];
  for (let i = 1; i < ticks.length; i++) if (ticks[i].open > 0 && ticks[i - 1].open > 0) periods.push(ticks[i].start - ticks[i - 1].start);
  const procsReads = reads.filter((r) => r.phase === 'procs');
  const otherReads = reads.filter((r) => r.phase !== 'procs');
  const firstLaunch = runs.length ? Math.min(...runs.map((r) => r.started_at)) : null;
  const res = {
    mode, code, status, stopped, wallMs, cpuMs, runs, ticks, open, idle, periods, procsReads, otherReads, helpers, helpersLeft,
    records, recordsLeft, strays, killed, left, firstLaunch, loopStart,
  };
  report(res);
  return res;
}

function report(r) {
  say('');
  say(`== mode ${r.mode}: ${r.mode === 'on' ? 'processCleanup true, processScanSeconds 0 (the defaults)' : 'processCleanup false'}; tickMs ${TICK}; builder session ${HOLD_MS / 1000} s; ${process.platform}, node ${process.version}`);
  say(`loop exit ${r.code} after ${r1(r.wallMs / 1000)} s; task ${r.status}${r.stopped ? ' (stopped by the watchdog)' : ''}; runs: ${r.runs.map((x) => `${x.role} ${r1((x.ended_at - x.started_at) / 1000)} s ${x.classification ?? ''}`.trim()).join(', ')}`);
  say(`CPU of this process (the supervisor loop and the drill's timing) during the loop: ${r1(r.cpuMs)} ms, ${r1(r.cpuMs / Math.max(1, r.ticks.length))} ms per tick`);
  say(`ticks: ${r.ticks.length}; with an open run ${r.open.length}, without ${r.idle.length}`);
  say(`  with an open run: tick ${stat(r.open.map((t) => t.ms))}`);
  say(`    procs phase ${stat(r.open.map((t) => t.phases.procs ?? 0))}`);
  say(`    the other phases ${stat(r.open.map((t) => t.ms - (t.phases.procs ?? 0)))}`);
  say(`    period, tick start to tick start ${stat(r.periods)}`);
  say(`    longest event-loop delay in the period (the tick and the sleep after it) ${stat(r.open.map((t) => t.delayMax).filter((x) => x != null))}`);
  say(`  without an open run: tick ${stat(r.idle.map((t) => t.ms))}; procs phase ${stat(r.idle.map((t) => t.phases.procs ?? 0))}`);
  // where the longest delays fell: the tick of that period and its slowest phases (a hint only: the delay can also come
  // from a callback in the sleep after the tick, such as a cleanup still in flight or a session's output)
  const worst = r.ticks.map((t, i) => ({ t, i })).filter((x) => x.t.delayMax != null).sort((p, q) => q.t.delayMax - p.t.delayMax).slice(0, 3);
  for (const { t, i } of worst) {
    const slow = Object.entries(t.phases).sort((p, q) => q[1] - p[1]).slice(0, 3).map(([k, v]) => `${k} ${r1(v)}`).join(', ');
    say(`  event-loop delay ${r1(t.delayMax)} ms in the period of tick ${i + 1} (open runs ${t.open}; tick ${r1(t.ms)} ms; slowest phases: ${slow || '-'})`);
  }
  const watchEnds = r.ticks.filter((t, i) => i + 1 < r.ticks.length && t.open > r.ticks[i + 1].open);
  say(`  watch phase in the ticks where a run ended (its cleanup included) ${stat(watchEnds.map((t) => t.phases.watch ?? 0))}`);
  if (r.mode === 'on') {
    const pr = r.procsReads;
    say(`table reads in the procs phase: ${pr.length}, via ${[...new Set(pr.map((x) => x.via))].join(',') || '-'}; first ${pr.length ? r1(pr[0].ms) : 'n/a'} ms, the rest ${stat(pr.slice(1).map((x) => x.ms))}; processes in a table ${pr.length ? `${Math.min(...pr.map((x) => x.n))}-${Math.max(...pr.map((x) => x.n))}` : 'n/a'}`);
    say(`table reads in other phases (run-end cleanups, sweeps): ${r.otherReads.length}: ${stat(r.otherReads.map((x) => x.ms))}`);
    for (const h of r.helpers) {
      say(`scan helper pid ${h.pid} (${h.mode}) started ${r1((h.startMs - r.loopStart) / 1000)} s after the loop began${r.firstLaunch ? `, ${r1((r.firstLaunch - h.startMs) / 1000)} s before the first launch` : ''}`);
    }
    if (!r.helpers.length) say(`scan helper: none (${process.platform === 'win32' ? 'none was named' : 'Windows only'})`);
  }
  const results = {};
  for (const p of r.records) results[p.result ?? 'not cleaned'] = (results[p.result ?? 'not cleaned'] ?? 0) + 1;
  say(`recorded processes: ${r.records.length} ${JSON.stringify(results)}; left running: ${r.recordsLeft.length}; scan helpers left running: ${r.helpersLeft.length}`);
  const list = (ps) => ps.map((p) => `${p.pid} ${p.what}`).join(', ');
  say(`the session's background processes left running after the loop (their command line names the scratch folder): ${r.strays.length}${r.strays.length ? ` (${list(r.strays)})` : ''}`);
  say(`the drill's clean-up: release file written; killed by recorded identity: ${r.killed.length ? JSON.stringify(r.killed) : 'none'}; background processes still running after it: ${r.left.length}${r.left.length ? ` (${list(r.left)}; not killed, end them by hand)` : ''}`);
}

const results = [];
for (const mode of MODES) results.push(await runMode(mode));
const on = results.find((r) => r.mode === 'on');
const off = results.find((r) => r.mode === 'off');
if (on && off) {
  const m = (r, f) => median(r.open.map(f));
  const tickOn = m(on, (t) => t.ms);
  const tickOff = m(off, (t) => t.ms);
  say('');
  say(`== with an open run, median: tick ${r1(tickOn)} ms on vs ${r1(tickOff)} ms off (${tickOn >= tickOff ? '+' : ''}${r1(tickOn - tickOff)} ms); procs phase ${r1(m(on, (t) => t.phases.procs ?? 0))} vs ${r1(m(off, (t) => t.phases.procs ?? 0))} ms; ` +
    `period ${r1(median(on.periods))} vs ${r1(median(off.periods))} ms; the scan is ${r1((100 * m(on, (t) => t.phases.procs ?? 0)) / (TICK + tickOn))} % of the tick period`);
}
const ok = results.every((r) => r.code === 0 && r.status === 'SUBMITTED' && !r.stopped && !r.helpersLeft.length && !r.recordsLeft.length && (r.mode === 'off' || !r.strays.length) && !r.left.length);
say(`drill ${ok ? 'OK' : 'FAILED'}${a.keep ? `; scratch folders kept in ${DIR}` : ''}`);
if (!a.keep && !a.dir) { try { rmSync(DIR, { recursive: true, force: true }); } catch { /* left for the OS temp cleanup */ } }
process.exitCode = ok ? 0 : 1;
