#!/usr/bin/env node
// Live drill for the task runner: REAL headless Claude sessions in a disposable scratch repo with a local bare remote
// (nothing is pushed anywhere else). The scratch repo has no GitHub: the tasks are runner issues in the fake gh
// (test/fixtures/devflow/fake-gh.mjs, state in <dir>/gh.json), each task ends SUBMITTED with its PR ready, and the drill
// merges each submitted PR into the remote's main as a founder would, then starts the next supervisor, until a run ends
// with no SUBMITTED task. It costs subscription usage, so it is never run by the tests.
//
//   node .claude/supervisor/drill/live-drill.mjs run    [--dir <empty dir>] [--claude <path to claude.exe>] [--timeout-min 120]
//        [--kill-after-sec 45] [--claude-json '["<node.exe>","<absolute path>/test/fixtures/fake-claude.mjs"]']
//   node .claude/supervisor/drill/live-drill.mjs verify [--dir <drill dir>]
//
// --claude-json is a dry run of the drill harness itself with the fake CLI. The sessions run in the scratch repo's
// worktrees, so every path in it must be absolute (a relative path that exists from the current folder is resolved).
// Dry run from this repo's root (Git Bash), as docs/dev/SUPERVISOR.md shows it:
//   FAKE_CLAUDE_SCENARIO="$(node -p "require('path').resolve('test/fixtures/drill-scenario.json')")" \
//   node .claude/supervisor/drill/live-drill.mjs run --kill-after-sec 6 \
//     --claude-json "$(node -p "JSON.stringify([process.execPath, require('path').resolve('test/fixtures/fake-claude.mjs')])")"
//
// `run` builds <dir>/repo (a copy of this repo's .claude/ plus a tiny Node project) and <dir>/remote.git, seeds the four
// drill tasks straight into the state (test/fixtures/devflow/seed-runner-tasks.mjs: the runner's queue is GitHub issues
// labelled runner, and the scratch repo has none), starts the supervisor with sonnet/low routing and injects: a review
// rejection (drillFaults, attempt 0 of drill-math), an owner-blocked task (drill-owner), a dependent task (drill-double
// after drill-math), a hard kill of a running builder session (drill-slow) and a kill + restart of the supervisor
// itself (in the first rounds). `verify` checks the database and git afterwards and exits 0 only when every check passes. The drill directory
// is kept for inspection.
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_REPO = path.resolve(HERE, '..', '..', '..');
const LAST = path.join(tmpdir(), 'claude-program-drill-last.json');
const TASKS = ['drill-math', 'drill-owner', 'drill-double', 'drill-slow'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (s) => process.stdout.write(`[drill ${new Date().toISOString().slice(11, 19)}] ${s}\n`);

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[i + 1]?.startsWith('--') || argv[i + 1] === undefined ? true : argv[++i];
    else out._.push(argv[i]);
  }
  return out;
}

function git(cwd, ...a) {
  const r = spawnSync('git', a, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function sup(paths, ...a) {
  return spawnSync(process.execPath, [paths.cli, ...a, '--state-dir', paths.state], { cwd: paths.repo, encoding: 'utf8', windowsHide: true });
}

function q(paths, sql, ...p) {
  const db = new DatabaseSync(path.join(paths.state, 'program.db'));
  try { return db.prepare(sql).all(...p); } finally { db.close(); }
}

function killTree(pid) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } }
}

// The four drill tasks (disposable scratch repo; nothing here is real), seeded before the supervisor starts.
const DRILL_TASKS = [
  { id: 'drill-math', title: 'add(a, b)', files: ['lib/math.mjs', 'test/math.test.mjs'], verification: ['node --test'],
    brief: 'Create lib/math.mjs exporting add(a, b) and test/math.test.mjs (node:test) proving add(2, 3) === 5.' },
  { id: 'drill-owner', title: 'Pick the currency format',
    brief: 'This needs an owner decision (which currency format the product shows). Do not implement anything: return '
      + 'status "blocked" with blockedKind "owner".' },
  { id: 'drill-double', title: 'double(x) via add', deps: ['drill-math'], files: ['lib/double.mjs', 'test/double.test.mjs'],
    verification: ['node --test'],
    brief: 'Add lib/double.mjs exporting double(x) implemented with add from lib/math.mjs, and test/double.test.mjs.' },
  { id: 'drill-slow', title: 'greet(name)', files: ['lib/greet.mjs', 'test/greet.test.mjs'], verification: ['node --test'],
    brief: 'Add lib/greet.mjs exporting greet(name) returning "Hello, <name>!" and test/greet.test.mjs. Before writing '
      + 'code, run `node -e "setTimeout(()=>{}, 90000)"` once (a deliberate 90 s pause the drill uses).' },
];
const SEED = path.join(SOURCE_REPO, 'test', 'fixtures', 'devflow', 'seed-runner-tasks.mjs');

const CLAUDE_MD = `# Scratch repo for the task runner live drill

Disposable. Nothing here is real product code. No network, no deploys, no credentials. Results are "drill only".
Commit with explicit paths, never --no-verify, never push to main.
`;

async function runDrill(opts) {
  const dir = path.resolve(opts.dir && opts.dir !== true ? opts.dir : path.join(tmpdir(), `claude-program-drill-${Date.now()}`));
  if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} is not empty`);
  const claude = opts.claude && opts.claude !== true ? opts.claude
    : path.join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  // sessions start in the scratch worktrees: a relative path in --claude-json would not resolve there
  const claudeBin = (opts['claude-json'] && opts['claude-json'] !== true ? JSON.parse(opts['claude-json']) : [claude])
    .map((a) => (!path.isAbsolute(a) && existsSync(path.resolve(a)) ? path.resolve(a) : a));
  if (!existsSync(claudeBin.at(-1))) throw new Error(`claude binary not found at ${claudeBin.at(-1)} (pass --claude)`);
  const killAfterMs = (Number(opts['kill-after-sec']) || 45) * 1000;
  const paths = { dir, repo: path.join(dir, 'repo'), remote: path.join(dir, 'remote.git'),
    state: path.join(dir, 'state'), tasks: path.join(dir, 'tasks.json') };
  paths.cli = path.join(paths.repo, '.claude', 'supervisor', 'supervisor.mjs');
  mkdirSync(dir, { recursive: true });
  log(`drill dir ${dir}`);

  // scratch repo + bare remote
  git(dir, 'init', '-q', '--bare', '-b', 'main', paths.remote);
  git(dir, 'init', '-q', '-b', 'main', paths.repo);
  for (const [k, v] of [['user.name', 'supervisor-drill'], ['user.email', 'drill@test.invalid'], ['core.autocrlf', 'false']]) git(paths.repo, 'config', k, v);
  cpSync(path.join(SOURCE_REPO, '.claude'), path.join(paths.repo, '.claude'), { recursive: true,
    filter: (src) => !/[\\/](handoffs|worktrees)([\\/]|$)|settings\.local\.json$/.test(src) });
  writeFileSync(path.join(paths.repo, 'CLAUDE.md'), CLAUDE_MD);
  writeFileSync(path.join(paths.repo, '.gitignore'), '.worktrees/\nnode_modules/\n');
  writeFileSync(path.join(paths.repo, 'package.json'), `${JSON.stringify({ name: 'drill', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`);
  mkdirSync(path.join(paths.repo, 'lib'));
  mkdirSync(path.join(paths.repo, 'test'));
  writeFileSync(path.join(paths.repo, 'lib', 'id.mjs'), 'export const id = (x) => x;\n');
  writeFileSync(path.join(paths.repo, 'test', 'id.test.mjs'), "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { id } from '../lib/id.mjs';\ntest('id', () => assert.equal(id(1), 1));\n");
  git(paths.repo, 'add', '-A');
  git(paths.repo, 'commit', '-q', '-m', 'drill: scratch repo');
  git(paths.repo, 'remote', 'add', 'origin', paths.remote);
  git(paths.repo, 'push', '-q', 'origin', 'main:main');
  spawnSync(process.execPath, [path.join(paths.repo, '.claude', 'hooks', 'install-git-hooks.mjs')], { cwd: paths.repo, stdio: 'ignore' });
  writeFileSync(paths.tasks, JSON.stringify(DRILL_TASKS, null, 2));

  // the fake gh (the supervisor children inherit these): issues, PRs and comments live in <dir>/gh.json; a PR's head is
  // its branch tip in the bare remote
  Object.assign(process.env, { DEVFLOW_FAKE_GH_STATE: path.join(dir, 'gh.json'), DEVFLOW_FAKE_GH_LOG: path.join(dir, 'gh.log'),
    DEVFLOW_FAKE_GH_LOGIN: 'founder-a-gh', DEVFLOW_FAKE_GH_REMOTE: paths.remote });
  const low = { model: 'claude-sonnet-5-5', effort: 'low' };
  const config = {
    repoRoot: paths.repo, remote: 'origin', claudeBin, github: true, repo: 'drill/scratch',
    ghBin: [process.execPath, path.join(SOURCE_REPO, 'test', 'fixtures', 'devflow', 'fake-gh.mjs')], claimSettleMs: 1, ciPollSeconds: 1, push: true, npmInstall: false, integrationChecks: [[process.execPath, '--test']],
    routing: { builder: low, reviewer: low, qa: low, coordinator: low, qaEscalated: low },
    budgetUsd: { builder: 3, reviewer: 2, qa: 1, coordinator: 2 }, maxWriters: 2, maxSessions: 4, tickMs: 3000, stallMinutes: 15,
    coordinator: { enabled: true }, drillFaults: { rejectReview: { 'drill-math': [0] } },
  };
  writeFileSync(path.join(dir, 'config.input.json'), JSON.stringify(config, null, 2));
  const init = sup(paths, 'init', '--config', path.join(dir, 'config.input.json'));
  if (init.status !== 0) throw new Error(`init failed: ${init.stderr}`);
  const seed = spawnSync(process.execPath, [SEED, paths.state, paths.tasks, '--gh-state', path.join(dir, 'gh.json')], { cwd: paths.repo, env: process.env, encoding: 'utf8', windowsHide: true });
  if (seed.status !== 0) throw new Error(`seeding the drill tasks failed: ${seed.stderr}`);
  log(seed.stdout.trim());
  const record = { ...paths, mainSha: git(paths.repo, 'rev-parse', 'main'), startedAt: Date.now(), faults: {} };
  const save = () => { writeFileSync(path.join(dir, 'drill.json'), JSON.stringify(record, null, 2)); writeFileSync(LAST, JSON.stringify({ dir })); };
  save();

  const start = (n) => {
    const fd = openSync(path.join(dir, `supervisor-${n}.log`), 'a');
    const child = spawn(process.execPath, [paths.cli, 'run', '--until-idle', '--state-dir', paths.state], { cwd: paths.repo, stdio: ['ignore', fd, fd], windowsHide: true });
    const done = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    log(`supervisor ${n} started (pid ${child.pid})`);
    return { child, done };
  };
  let n = 1;
  let current = start(n);
  record.merges = [];
  const merged = new Set();
  const deadline = Date.now() + (Number(opts['timeout-min']) || 120) * 60_000;
  let exited = null;
  current.done.then((c) => { exited = c; });

  for (;;) {
  // fault injection, from what the database shows
  while (exited === null && Date.now() < deadline) {
    await sleep(2000);
    if (!existsSync(path.join(paths.state, 'program.db'))) continue;
    if (!record.faults.stepKill) {
      const r = q(paths, `SELECT r.id, r.pid, r.started_at, r.step_id FROM runs r JOIN steps s ON s.id = r.step_id
        WHERE s.task_id = 'drill-slow' AND s.role = 'builder' AND r.ended_at IS NULL AND r.pid IS NOT NULL`)[0];
      if (r && Date.now() - r.started_at > killAfterMs) {
        killTree(r.pid);
        record.faults.stepKill = { run: r.id, step: r.step_id, pid: r.pid, at: Date.now() };
        save();
        log(`hard-killed the drill-slow builder session (run ${r.id}, pid ${r.pid})`);
      }
    } else if (!record.faults.supervisorKill) {
      const live = q(paths, 'SELECT r.id FROM runs r WHERE r.ended_at IS NULL AND r.pid IS NOT NULL AND r.id != ?', record.faults.stepKill.run)[0];
      if (live) {
        current.child.kill('SIGKILL');
        await current.done;
        record.faults.supervisorKill = { at: Date.now(), liveRun: live.id };
        save();
        log(`killed supervisor ${n} while run ${live.id} was live; restarting in 2 s`);
        await sleep(2000);
        exited = null;
        current = start(++n);
        current.done.then((c) => { exited = c; });
      }
    }
  }
  if (exited === null) break; // the deadline
  const submitted = q(paths, "SELECT id FROM tasks WHERE status = 'SUBMITTED' ORDER BY id").map((t) => t.id).filter((id) => !merged.has(id));
  if (!submitted.length || Date.now() >= deadline) break;
  for (const id of submitted) {
    const m = founderMerge(paths, id);
    merged.add(id);
    record.merges.push({ task: id, ...m, at: Date.now() });
    log(`merged PR #${m.pr} (task/${id}) into main as a founder would: ${m.sha}`);
  }
  save();
  exited = null;
  current = start(++n);
  current.done.then((c) => { exited = c; });
  }
  if (exited === null) {
    log('timeout: stopping the supervisor and its sessions');
    sup(paths, 'stop', '--now');
    await current.done;
  }
  record.endedAt = Date.now();
  record.exitCode = exited;
  save();
  log(`supervisor exited with ${exited}. Status:\n${sup(paths, 'status').stdout}`);
  log(`now run: node .claude/supervisor/drill/live-drill.mjs verify --dir "${dir}"`);
  return 0;
}

/**
 * Merges task `id`'s PR as a founder would: in a fresh clone of the remote, `git merge --no-ff` of origin/task/<id> onto
 * main, pushed to the remote's main; then that PR in the fake gh is MERGED at the merge commit (the next supervisor's PR
 * poll makes the task INTEGRATED at it). Returns { pr, sha }.
 */
let mergeNo = 0;
function founderMerge(paths, id) {
  const file = path.join(paths.dir, 'gh.json');
  const s = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const pr = (s.prs ?? []).find((p) => p.headRefName === `task/${id}`);
  if (!pr) throw new Error(`founderMerge: task ${id} has no PR in the fake gh`);
  const c = path.join(paths.dir, `merge-${++mergeNo}-${id.replace(/\W/g, '_')}`);
  git(paths.dir, 'clone', '-q', paths.remote, c);
  for (const [k, v] of [['user.name', 'founder'], ['user.email', 'founder@test.invalid'], ['core.autocrlf', 'false']]) git(c, 'config', k, v);
  git(c, 'checkout', '-q', 'main');
  git(c, 'merge', '--no-ff', '-q', '-m', `Merge pull request #${pr.number} from task/${id}`, `origin/task/${id}`);
  git(c, 'push', '-q', 'origin', 'HEAD:main');
  const sha = git(c, 'rev-parse', 'HEAD');
  Object.assign(pr, { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: sha });
  writeFileSync(file, JSON.stringify(s));
  return { pr: pr.number, sha };
}

function verify(opts) {
  const dir = opts.dir && opts.dir !== true ? path.resolve(opts.dir) : JSON.parse(readFileSync(LAST, 'utf8')).dir;
  const rec = JSON.parse(readFileSync(path.join(dir, 'drill.json'), 'utf8'));
  const paths = rec;
  const checks = [];
  const check = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), detail });
  const tasks = Object.fromEntries(q(paths, 'SELECT * FROM tasks').map((t) => [t.id, t]));
  const steps = q(paths, 'SELECT * FROM steps ORDER BY id');
  const runs = q(paths, 'SELECT * FROM runs ORDER BY id');
  const ev = (type) => q(paths, 'SELECT * FROM events WHERE type = ? ORDER BY id', type);
  const statusTs = (id, to) => ev('task_status').find((e) => e.task_id === id && JSON.parse(e.detail).to === to)?.ts ?? Infinity;

  const added = ev('task_added').map((e) => e.task_id);
  check('the four drill tasks were seeded', TASKS.every((t) => added.includes(t) && tasks[t]), `added: ${added.join(', ')}`);
  for (const role of ['builder', 'reviewer', 'qa']) check(`${role} ran`, steps.some((s) => s.role === role && s.status === 'succeeded'));
  const mathReviews = steps.filter((s) => s.task_id === 'drill-math' && s.role === 'reviewer');
  check('rejection -> rework -> accept (drill-math)', ev('drill_fault').length >= 1 && steps.some((s) => s.task_id === 'drill-math' && s.purpose === 'rework')
    && mathReviews.length >= 2 && tasks['drill-math']?.status === 'INTEGRATED', `status ${tasks['drill-math']?.status}, reviews ${mathReviews.length}`);
  const ownerBlockedAt = statusTs('drill-owner', 'BLOCKED');
  const othersAfter = ['drill-math', 'drill-double', 'drill-slow'].filter((t) => statusTs(t, 'INTEGRATED') > ownerBlockedAt);
  check('owner-blocked task did not stop the others', tasks['drill-owner']?.status === 'BLOCKED' && tasks['drill-owner']?.blocked_kind === 'owner'
    && othersAfter.length >= 1, `drill-owner ${tasks['drill-owner']?.status}/${tasks['drill-owner']?.blocked_kind}; integrated after it: ${othersAfter.join(', ')}`);
  const doubleBuild = steps.find((s) => s.task_id === 'drill-double' && s.role === 'builder');
  check('dependent started after its dependency integrated', doubleBuild && doubleBuild.created_at >= statusTs('drill-math', 'INTEGRATED')
    && tasks['drill-double']?.status === 'INTEGRATED');
  const killed = rec.faults?.stepKill;
  const killedRuns = killed ? runs.filter((r) => r.step_id === killed.step) : [];
  check('a resume run after the hard kill', killed && killedRuns.some((r) => r.id === killed.run && ['crashed', 'stalled'].includes(r.classification))
    && killedRuns.some((r) => r.id > killed.run && r.mode === 'resume'), killedRuns.map((r) => `${r.run_no}:${r.mode}:${r.classification}`).join(' '));
  const sk = rec.faults?.supervisorKill;
  const liveRun = sk && runs.find((r) => r.id === sk.liveRun);
  const second = liveRun ? runs.filter((r) => r.step_id === liveRun.step_id && r.id !== liveRun.id && r.started_at >= liveRun.started_at
    && r.started_at < (liveRun.ended_at ?? Infinity)) : [];
  const adopted = sk && ev('run_adopted').some((e) => JSON.parse(e.detail).run === sk.liveRun);
  check('supervisor restart: lock taken over, the live run adopted (or classified), no second session', sk && ev('lock_takeover').length >= 1
    && liveRun?.ended_at && second.length === 0, adopted ? 'adopted' : 'it ended during the restart gap and was classified from its file');
  const merges = git(paths.remote, 'log', '--merges', '--format=%s', `${rec.mainSha}..main`).split('\n').filter(Boolean);
  const integrated = Object.values(tasks).filter((t) => t.status === 'INTEGRATED');
  check('one founder merge on main per integrated task', integrated.every((t) => merges.filter((m) => m.endsWith(` from task/${t.id}`)).length === 1)
    && merges.length === integrated.length, merges.join(' | '));
  const pushes = ev('push_attempt').map((e) => JSON.parse(e.detail)).map((d) => `${d.dst}@${d.sha}`);
  check('each push happened once', new Set(pushes).size === pushes.length, `${pushes.length} pushes`);
  const recMerges = rec.merges ?? [];
  check("each integrated task's integrated_sha is its merge commit", integrated.length > 0
    && integrated.every((t) => recMerges.some((m) => m.task === t.id && m.sha === t.integrated_sha)));
  const firstParent = git(paths.remote, 'rev-list', '--first-parent', `${rec.mainSha}..main`).split('\n').filter(Boolean);
  check('main moved only by the founder merges', firstParent.every((sha) => recMerges.some((m) => m.sha === sha)),
    `${firstParent.length} first-parent commits, ${recMerges.length} merges`);
  const ghFile = path.join(dir, 'gh.json');
  const gh = existsSync(ghFile) ? JSON.parse(readFileSync(ghFile, 'utf8')) : {};
  const prOf = (id) => (gh.prs ?? []).find((p) => p.headRefName === `task/${id}`);
  check("every integrated task's PR got the devflow:submit verification comment", integrated.length > 0
    && integrated.every((t) => (prOf(t.id)?.comments ?? []).some((c) => String(c.body).includes('devflow:submit'))));
  const initOf = (r) => { try { return readFileSync(r.out_file, 'utf8').split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((o) => o?.type === 'system' && o.subtype === 'init'); } catch { return null; } };
  const inits = runs.map(initOf).filter(Boolean);
  check('every session: no MCP servers, permission mode auto', inits.length > 0 && inits.every((i) => (i.mcp_servers ?? []).length === 0 && i.permissionMode === 'auto'),
    `${inits.length} init lines; modes: ${[...new Set(inits.map((i) => i.permissionMode))].join(', ')}`);
  const norm = (p) => path.resolve(String(p ?? '')).toLowerCase();
  const roleOf = (r) => steps.find((s) => s.id === r.step_id)?.role;
  const reviewCwds = runs.filter((r) => ['reviewer', 'qa'].includes(roleOf(r))).map((r) => initOf(r)?.cwd).filter(Boolean);
  check('reviewer and qa sessions ran in the pinned harness (<state>/pinned/<sha>)', reviewCwds.length > 0
    && reviewCwds.every((c) => norm(c).startsWith(norm(path.join(paths.state, 'pinned')) + path.sep)), `${reviewCwds.length} sessions`);
  const structured = runs.filter((r) => r.classification === 'succeeded').map((r) => {
    const res = readFileSync(r.out_file, 'utf8').split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((o) => o?.type === 'result');
    return Boolean(res?.structured_output);
  });
  check('succeeded runs returned structured_output (info: the fenced-json fallback also works)', structured.every(Boolean), `${structured.filter(Boolean).length}/${structured.length}`);

  for (const c of checks) process.stdout.write(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? `  (${c.detail})` : ''}\n`);
  const failed = checks.filter((c) => !c.ok).length;
  process.stdout.write(`\n${checks.length - failed}/${checks.length} checks passed in ${dir}\n`);
  return failed ? 1 : 0;
}

const opts = args(process.argv.slice(2));
const cmd = opts._[0];
if (cmd === 'run') process.exitCode = await runDrill(opts);
else if (cmd === 'verify') process.exitCode = verify(opts);
else {
  process.stdout.write('usage: live-drill.mjs run [--dir <empty dir>] [--claude <path>] [--timeout-min n] | verify [--dir <drill dir>]\n');
  process.exitCode = cmd ? 2 : 0;
}
