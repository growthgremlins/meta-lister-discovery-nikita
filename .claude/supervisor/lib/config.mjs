// Supervisor configuration: <state dir>/config.json merged over DEFAULTS, validated on every load.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sha256, UserError } from './util.mjs';

/** Branches the supervisor never merges into or pushes to. */
export const PROTECTED_BRANCHES = ['main', 'dev/m0-lean-slice'];

export const BASE_DISALLOWED_TOOLS = ['CronCreate', 'CronDelete', 'CronList', 'RemoteTrigger', 'ScheduleWakeup',
  'PushNotification', 'Workflow', 'DesignSync', 'EnterWorktree', 'ExitWorktree'];
export const WEB_TOOLS = ['WebFetch', 'WebSearch'];

export const DEFAULTS = {
  repoRoot: null, // filled by `init` from the current git checkout
  worktreesDir: null, // default <repoRoot>/.worktrees
  remote: 'origin',
  // #311: the runner branches task work from <remote>/<base> and opens each task's PR into it on GitHub `repo`
  base: 'main',
  repo: null, // owner/name; null: the "repo" of <repoRoot>/.github/devflow.json (required: still null when that has none is refused)
  queueLabel: 'runner', // an issue carrying this label, added by one of `queuers`, is queued for the runner
  queuers: ['founder-a-gh', 'founder-b-gh'],
  ciPollSeconds: 120, // how often a SUBMITTED task's PR checks are read
  claimHeartbeatMinutes: 60, // how often the runner refreshes its claim comment on an issue it works
  claimStaleHours: 72, // a claim not refreshed for this long may be taken over
  claimSettleMs: 3000, // wait after claiming before re-reading the issue, so a racing claim is seen
  claudeBin: [process.platform === 'win32' ? path.join(homedir(), '.local', 'bin', 'claude.exe') : path.join(homedir(), '.local', 'bin', 'claude')],
  ghBin: ['gh'],
  // #311, D81: always on (every task is queued from a GitHub issue and goes to <base> through its own PR on `repo`); kept only so
  // an old config.json that says "github": true still loads. Anything else is refused by validateConfig.
  github: true,
  push: true, // push task branches only (explicit refspecs); never <base> or a protected branch
  npmInstall: true, // run npmInstallCommand in a new task worktree that has package.json but no node_modules
  npmInstallCommand: 'npm ci',
  integrationChecks: [['npm', 'run', 'typecheck']], // argv arrays, spawned without a shell; CI runs the full suite on the PR
  checkTimeoutMinutes: 30,
  tickMs: 5000,
  stallMinutes: 30,
  // dev-64: record the processes of each run and kill them when the run ends (docs/dev/SUPERVISOR.md); false turns the
  // scans and the cleanup off (the session's tree is still killed on stall, cancel and stop --now, as before)
  processCleanup: true,
  // how often the processes of open runs are scanned for ownership (0: every tick; on Windows a scan is one query to the
  // persistent helper, about 0.3 s); a run's end always scans
  processScanSeconds: 0,
  maxRunsPerStep: 4,
  backoffSeconds: [30, 120, 300],
  // issue #62: waits before each retry of a transient git push / fetch / gh failure, then the waits before each automatic
  // retry of a task blocked only by such failures (about an hour in all) before it waits for a person
  transientRetrySeconds: [30, 120, 300],
  transientCooldownMinutes: [10, 20, 30],
  maxPauseHours: 30,
  usageCeiling: 0.92,
  usageResumeGraceSec: 60,
  heartbeatFreshSec: 60,
  takeoverStaleSec: 120,
  maxWriters: 3,
  maxSessions: 6,
  maxConflictReworks: 2,
  budgetUsd: { builder: 40, reviewer: 15, qa: 10, coordinator: 10 },
  routing: {
    builder: { model: 'claude-opus-5-5', effort: 'high' },
    reviewer: { model: 'claude-opus-5-5', effort: 'xhigh' },
    qa: { model: 'claude-sonnet-5-5', effort: 'medium' },
    coordinator: { model: 'claude-opus-5-5', effort: 'high' },
    qaEscalated: { model: 'claude-opus-5-5', effort: 'high' },
  },
  coordinator: { enabled: true },
  // where each session's and check's private TEMP goes (step-<id>, check-<task>-<i>, install-<task>); an absolute path
  // outside the repo, the worktrees and any .git dir. Default: defaultTempRoot(<state dir>)
  tempRoot: null,
  drillFaults: {}, // live drill only: { rejectReview: { "<task id>": [<attempt>, ...] } }
};

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
function merge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over ?? {})) out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
  return out;
}

export const normBranch = (b) => String(b ?? '').trim().replace(/^refs\/heads\//, '');
export const isProtectedBranch = (b) => PROTECTED_BRANCHES.includes(normBranch(b).toLowerCase());

export function gitTopLevel(cwd) {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? path.resolve(r.stdout.trim()) : null;
}
function gitCommonDir(cwd) {
  const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? path.resolve(r.stdout.trim()) : null;
}

/**
 * --state-dir, else CLAUDE_SUPERVISED_STATE_DIR (what a supervised session carries), else CLAUDE_PROGRAM_STATE_DIR (an
 * operator's shell), else <git common dir>/claude-runner (per clone, never committed; #311: the PR-based runner's state
 * starts fresh there, apart from the old program supervisor's claude-program).
 */
export function resolveStateDir(explicit, cwd = process.cwd()) {
  if (explicit) return path.resolve(explicit);
  if (process.env.CLAUDE_SUPERVISED_STATE_DIR) return path.resolve(process.env.CLAUDE_SUPERVISED_STATE_DIR);
  if (process.env.CLAUDE_PROGRAM_STATE_DIR) return path.resolve(process.env.CLAUDE_PROGRAM_STATE_DIR);
  const common = gitCommonDir(cwd);
  if (!common) throw new UserError('Not inside a git checkout: pass --state-dir <dir>.');
  return path.join(common, 'claude-runner');
}

// Windows drops trailing dots and spaces from each name in a path for most programs (SQLite opens <dir>.\x.db as
// <dir>\x.db), while Node's fs keeps them: "<state>." is the state dir to the store but another folder to statSync, so
// only the path compare can see it is the same (#45). Also dropped from a \\?\ path, where Windows keeps them: that
// can only count a folder named with a trailing dot as the session's own, a refusal more.
const windowsNames = (p) => p.split(/([\\/]+)/).map((s, i) => (i % 2 === 0 && s !== '.' && s !== '..' ? s.replace(/[. ]+$/, '') : s)).join('');
const normPath = (p) => { const r = path.resolve(p); return process.platform === 'win32' ? windowsNames(r).toLowerCase() : r; };
const within = (p, root) => {
  const a = normPath(p);
  const b = normPath(root).replace(/[\\/]+$/, '');
  return a === b || a.startsWith(b + path.sep);
};
/** `p` resolved through links, 8.3 names and case as far as it exists; the part below that (not made yet) as given. */
function resolvedPath(p) {
  const abs = path.resolve(p);
  for (let cur = abs; ; cur = path.dirname(cur)) {
    try { return path.join(realpathSync.native(cur), path.relative(cur, abs)); } catch { /* not there (yet) */ }
    if (path.dirname(cur) === cur) return abs;
  }
}
/**
 * An existing folder's identity in the file system (device and file id, as bigints: an NTFS file id can pass 2^53), or
 * null: missing, unreadable, or a file system that reports no file ids (0).
 */
function folderId(p) {
  try {
    const s = statSync(p, { bigint: true });
    return s.ino ? `${s.dev}:${s.ino}` : null;
  } catch { return null; }
}
/**
 * Whether `a` and `b` are the same folder. Two existing folders compare by their identity in the file system, so every
 * route to one counts: case, 8.3 names, a trailing separator, links, \\?\ paths and the UNC loopback spellings
 * (\\localhost\C$\... resolves to itself, not to the local path, so no path compare can see it). A path that does not
 * exist yet, or a file system that reports no file ids, compares by the path, resolved as far as it exists.
 */
export function sameDir(a, b) {
  const id = folderId(a);
  return (id !== null && id === folderId(b)) || normPath(resolvedPath(a)) === normPath(resolvedPath(b));
}
/**
 * Whether `p` is `root` or inside it: as spelled, resolved through links, or with an existing folder on p's path that
 * is root by its identity in the file system (so a UNC loopback spelling of a folder in the repo counts, as in sameDir).
 */
export function insideDir(p, root) {
  const rootReal = resolvedPath(root);
  if ([path.resolve(p), resolvedPath(p)].some((q) => within(q, root) || within(q, rootReal))) return true;
  const id = folderId(root);
  if (id === null) return false;
  for (let cur = path.resolve(p); ; cur = path.dirname(cur)) {
    if (folderId(cur) === id) return true;
    if (path.dirname(cur) === cur) return false;
  }
}
/** Whether `p`, as spelled or resolved through links, has a .git folder on its path. */
const inGitDir = (p) => [path.resolve(p), resolvedPath(p)].some((q) => q.split(/[\\/]+/).some((s) => s.toLowerCase() === '.git'));

/**
 * The default root of the sessions' and checks' private temp folders: <this process's temp folder>/claude-program/
 * <12 hex of the state dir's hash>. Never under the state dir: by default that is inside .git, where the guard
 * (rightly) refuses writes and recursive deletes, so tests that work in TEMP would fail in a session (issue #44).
 */
export function defaultTempRoot(stateDir) {
  return path.join(tmpdir(), 'claude-program', sha256(normPath(stateDir)).slice(0, 12));
}

/**
 * Why `root` cannot hold the private temp folders (inside a .git dir, the repo or the worktrees folder,
 * also spelled through a link, \\?\ or a UNC loopback share: inGitDir, insideDir), or null.
 */
export function tempRootProblem(root, cfg) {
  if (inGitDir(root)) return `${root} is inside a .git directory`;
  for (const [what, dir] of [['the repo', cfg.repoRoot], ['the worktrees folder', cfg.worktreesDir]]) {
    if (dir && insideDir(root, dir)) return `${root} is inside ${what} (${dir})`;
  }
  return null;
}

/**
 * The longest TEMP a test run can have on Windows: git without core.longpaths cannot write a path over 259 characters,
 * a scratch bare remote takes no core.longpaths from the environment (git drops GIT_CONFIG_* for the other repository),
 * and the deepest path the repo's tests make inside a run's TEMP adds 138 (test/setup/private-temp.ts's mlp-run-XXXXXX,
 * the pre-push tests' meta-lister-devflow-prepush-XXXXXX/remote.git, git's objects/tmp_objdir-incoming-XXXXXX/xx/<38
 * hex>). Measured: 121 pushes, 122 fails with "Filename too long", as a 132-character TEMP failed them (issue #44).
 */
export const TEST_TEMP_MAX = 121;
/** The longest root that leaves a session's test run room: it adds \step-<id> (6 digits) and the prompts' \<n> (2 digits). */
export const TEMP_ROOT_MAX = TEST_TEMP_MAX - '\\step-123456\\12'.length;

/** Why the sessions' test runs under `root` would get a TEMP too deep for the repo's tests (Windows only), or null. */
export function tempDepthProblem(root, platform = process.platform) {
  if (platform !== 'win32' || root.length <= TEMP_ROOT_MAX) return null;
  return `the root of the sessions' temp folders ${root} has ${root.length} characters: a session's test run gets ` +
    `<root>\\step-<id>\\<n>, and the repo's deepest tests need a TEMP of at most ${TEST_TEMP_MAX} characters on Windows, so ` +
    `tests that push to a scratch bare remote fail with "Filename too long"; set tempRoot in config.json to an absolute ` +
    `folder of at most ${TEMP_ROOT_MAX} characters outside the repo and any .git directory`;
}

/**
 * A check's or npm install's temp folder name under `root` (check-<task>-<i>, install-<task>): as given, or on Windows,
 * when root\name would pass TEST_TEMP_MAX, its start and 8 hex of its hash (a task id has up to 48 characters). A root
 * too deep for even that (tempDepthProblem) keeps the name.
 */
export function tempFolderName(root, name, platform = process.platform) {
  const room = TEST_TEMP_MAX - root.length - 1;
  if (platform !== 'win32' || name.length <= room || room < 14) return name;
  return `${name.slice(0, room - 9)}-${sha256(name).slice(0, 8)}`;
}

/** The "repo" (owner/name) of <repoRoot>/.github/devflow.json, or null when the file or the key is missing or unreadable. */
function devflowRepo(repoRoot) {
  try {
    const repo = JSON.parse(readFileSync(path.join(repoRoot, '.github', 'devflow.json'), 'utf8'))?.repo;
    return repo == null ? null : repo;
  } catch { return null; }
}

export function withDefaults(raw, cwd = process.cwd()) {
  const cfg = merge(DEFAULTS, raw);
  cfg.repoRoot = path.resolve(cfg.repoRoot ?? gitTopLevel(cwd) ?? cwd);
  cfg.worktreesDir = path.resolve(cfg.worktreesDir ?? path.join(cfg.repoRoot, '.worktrees'));
  if (typeof cfg.base === 'string') cfg.base = normBranch(cfg.base);
  if (cfg.repo == null) cfg.repo = devflowRepo(cfg.repoRoot);
  if (typeof cfg.tempRoot === 'string' && path.isAbsolute(cfg.tempRoot)) cfg.tempRoot = path.resolve(cfg.tempRoot);
  return cfg;
}

/**
 * Integration checks run unattended in the task worktree before submit, so each is an argv array (spawned without a shell) and
 * no element may mention a push, a reset, main, dev/m0-lean-slice or --no-verify (as a word: "domain" is fine).
 */
const CHECK_FORBIDDEN = [['push', /(?<![a-z0-9])push/i], ['reset', /(?<![a-z0-9])reset/i], ['main', /(?<![a-z0-9])main(?![a-z0-9])/i],
  ['--no-verify', /--no-verify/i], ['dev/m0-lean-slice', /dev\/m0-lean-slice/i]];
export function checkProblems(checks) {
  if (!Array.isArray(checks)) return ['integrationChecks must be an array of argv arrays such as [["npm","run","typecheck"]]'];
  const problems = [];
  checks.forEach((c, i) => {
    if (!Array.isArray(c) || !c.length || c.some((a) => typeof a !== 'string' || !a)) {
      problems.push(`integrationChecks[${i}] must be an argv array of non-empty strings (no shell), such as ["npm","run","typecheck"]`);
      return;
    }
    for (const a of c) {
      for (const [word, re] of CHECK_FORBIDDEN) {
        if (re.test(a)) problems.push(`integrationChecks[${i}] mentions ${word} (${JSON.stringify(a.slice(0, 80))}): a check never pushes, resets or touches main or dev/m0-lean-slice`);
      }
    }
  });
  return problems;
}

export function validateConfig(cfg) {
  const problems = [];
  // #311: keys of the old staging-branch flow; an old config.json copied by hand is refused, not silently ignored
  if (cfg.staging !== undefined) problems.push('"staging" is gone (#311): every task goes to main through its own pull request; remove it from config.json');
  if (cfg.buildLogPath !== undefined) problems.push('"buildLogPath" is gone (#311): the pull request is the build log; remove it from config.json');
  if (!/^[\w.-]+$/.test(String(cfg.remote ?? ''))) problems.push('remote must be a remote name such as origin');
  if (typeof cfg.base !== 'string' || !cfg.base || cfg.base === 'HEAD' || !/^[\w./-]+$/.test(cfg.base)) {
    problems.push(`base must be a branch name such as main (got ${JSON.stringify(cfg.base)})`);
  }
  if (cfg.github !== true) {
    problems.push('"github": false is gone (#311): the runner always queues from GitHub issues and submits by pull request; remove it from config.json');
  }
  if (cfg.repo == null) problems.push('repo (owner/name) is required (#311): set it in config.json or in .github/devflow.json');
  else if (typeof cfg.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(cfg.repo)) {
    problems.push(`repo must look like owner/name (got ${JSON.stringify(cfg.repo)})`);
  }
  if (typeof cfg.queueLabel !== 'string' || !cfg.queueLabel.trim()) problems.push('queueLabel must be a non-empty string');
  if (!Array.isArray(cfg.queuers) || !cfg.queuers.length || cfg.queuers.some((x) => typeof x !== 'string' || !x.trim())) {
    problems.push('queuers must be a non-empty array of GitHub logins');
  }
  for (const k of ['claudeBin', 'ghBin']) {
    if (!Array.isArray(cfg[k]) || !cfg[k].length || cfg[k].some((x) => typeof x !== 'string' || !x)) problems.push(`${k} must be a non-empty array of strings`);
  }
  for (const k of ['tickMs', 'stallMinutes', 'maxRunsPerStep', 'maxPauseHours', 'maxWriters', 'maxSessions', 'heartbeatFreshSec', 'takeoverStaleSec']) {
    if (!(Number(cfg[k]) > 0)) problems.push(`${k} must be a positive number`);
  }
  for (const k of ['ciPollSeconds', 'claimHeartbeatMinutes', 'claimStaleHours', 'claimSettleMs']) {
    if (typeof cfg[k] !== 'number' || !(cfg[k] > 0)) problems.push(`${k} must be a positive number`);
  }
  if (!(Number(cfg.processScanSeconds) >= 0)) problems.push('processScanSeconds must be a number, 0 or more');
  if (typeof cfg.processCleanup !== 'boolean') problems.push('processCleanup must be true or false');
  if (!Array.isArray(cfg.backoffSeconds) || !cfg.backoffSeconds.length) problems.push('backoffSeconds must be a non-empty array');
  for (const k of ['transientRetrySeconds', 'transientCooldownMinutes']) {
    if (!Array.isArray(cfg[k]) || cfg[k].length > 10 || cfg[k].some((x) => !(Number(x) > 0))) problems.push(`${k} must be an array of at most 10 positive numbers`);
  }
  problems.push(...checkProblems(cfg.integrationChecks));
  for (const role of ['builder', 'reviewer', 'qa', 'coordinator', 'qaEscalated']) {
    if (!cfg.routing?.[role]?.model || !cfg.routing?.[role]?.effort) problems.push(`routing.${role} needs model and effort`);
  }
  if (cfg.tempRoot != null) {
    if (typeof cfg.tempRoot !== 'string' || !path.isAbsolute(cfg.tempRoot)) problems.push(`tempRoot must be an absolute folder path (got ${JSON.stringify(cfg.tempRoot)})`);
    else {
      const bad = tempRootProblem(cfg.tempRoot, cfg);
      if (bad) problems.push(`tempRoot ${bad}: the sessions' temp folders stay outside the repo and any .git directory (the guard refuses writes there)`);
    }
  }
  if (problems.length) throw new UserError(`Config refused: ${problems.join('; ')}`);
  return cfg;
}

export function loadConfig(stateDir) {
  const file = path.join(stateDir, 'config.json');
  if (!existsSync(file)) throw new UserError(`No config in ${stateDir}. Run: supervisor.mjs init --config <file>`);
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch (err) { throw new UserError(`config.json is not valid JSON: ${err.message}`); }
  return validateConfig(withDefaults(raw));
}
