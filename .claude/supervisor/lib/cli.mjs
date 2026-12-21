// The supervisor CLI. Exit codes: 0 ok, 1 not found / unhealthy, 2 config or usage error, 3 lock refused,
// 4 paused for the owner (run --until-idle), 86 an injected fault (tests and the live drill only).
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { GhError } from '../../../scripts/dev/devflow-lib.mjs';
import { loadConfig, resolveStateDir, sameDir, validateConfig, withDefaults } from './config.mjs';
import { openStore } from './db.mjs';
import { cancelTask, Engine, interruptRuns, isOurProcess } from './engine.mjs';
import { makeGh } from './gh.mjs';
import { revParse } from './git.mjs';
import { acquireLock, health, readLock, releaseLock } from './lock.mjs';
import { activePauses, credentialStops, pauseLine } from './pause.mjs';
import { pinTree } from './pin.mjs';
import { processAncestry, spawnDetached } from './proc.mjs';
import { importQueue } from './queue.mjs';
import { checkDeps, normalizePatch, resumeTarget } from './tasks.mjs';
import { envWithout, eventText, iso, now, parseJson, SESSION_VAR_PREFIXES, sleep, tail, UserError } from './util.mjs';

export const USAGE = `Program supervisor: runs the harness roles (coordinator, builder, reviewer, qa) as headless claude -p
sessions with durable state outside any model context. Docs: docs/dev/SUPERVISOR.md

Usage: node .claude/supervisor/supervisor.mjs <command> [options] [--state-dir <dir>]

  init --config <file|json>        write config.json into the state dir and create program.db
  start [--until-idle] [--tick-ms n]
                                   pin the base branch's harness (.claude/, CLAUDE.md, AGENTS.md, devflow-lib.mjs at
                                   <remote>/<base> as last fetched, else the local <base>) into <state>/pinned/<sha>/
                                   and run that pinned supervisor detached (log: <state>/supervisor.log); exit 3 when
                                   one runs
  run [--once] [--max-ticks n] [--until-idle] [--tick-ms n]
                                   the supervisor loop in the foreground, from this checkout's code (single
                                   instance; exit 3 when another one holds the lock)
  status [--json]                  supervisor, pinned harness, sign-in expiry, pauses, usage, tasks, open runs
  stop [--now]                     graceful: no new launches, wait for running sessions; --now: kill them
                                   (marked interrupted, resumed on the next run)
  health                           exit 0 only when a supervisor is alive with a fresh heartbeat
  unpause                          lift the sign-in pauses (after an owner fixed a sign-in problem); a usage
                                   limit still in force stays and lifts by itself
  queue                            import the queue now: open GitHub issues a founder labelled runner (cfg.queueLabel)
                                   become tasks, edited ones are updated, unlabelled ones cancelled
  task add                         refused: tasks come from GitHub issues (see queue)
  task update <id> --json <patch>  change fields (not the status)
  task show <id>                   the task with its steps and runs
  task list [--json]
  task cancel <id>                 stop and cancel a task that is not integrating
  task unblock <id> --note <text>  return a BLOCKED / ENGINEERING_BLOCKED task to work, with the note as findings
                                   (a CLAIMED_ELSEWHERE one goes back to READY)
  ledger get <key> | ledger set <key> <json>
  events [--tail n] [--json]

State dir: --state-dir, else CLAUDE_SUPERVISED_STATE_DIR (set in a supervised session), else CLAUDE_PROGRAM_STATE_DIR,
else <git common dir>/claude-runner.
Inside a supervised session (CLAUDE_SUPERVISED_STEP set), against that session's own state dir (the same folder by
any path to it), only the read-only commands work, plus task update|cancel for a coordinator step.
The operator commands are refused too from a process that descends from an open run's session, with or without those
variables. stop, unpause, init, ledger set and task unblock record their caller (pid, parent chain, cwd, argv).
`;

const VALUE_FLAGS = new Set(['--state-dir', '--config', '--max-ticks', '--tick-ms', '--file', '--note', '--tail']);

function parse(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--') && /^\s*[[{]/.test(next)) { flags.json = next; i++; } else flags.json = true;
    } else if (VALUE_FLAGS.has(a)) {
      if (argv[i + 1] === undefined) throw new UserError(`${a} needs a value`);
      flags[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[++i];
    } else if (a.startsWith('--')) {
      flags[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

const out = (s) => process.stdout.write(`${s}\n`);
const readJsonArg = (value, what) => {
  const text = existsSync(value) ? readFileSync(value, 'utf8') : value;
  const v = parseJson(text, undefined);
  if (v === undefined) throw new UserError(`${what} is neither a JSON file nor valid JSON`);
  return v;
};

export async function main(argv) {
  try {
    return await dispatch(parse(argv));
  } catch (err) {
    if (err instanceof UserError) { process.stderr.write(`${err.message}\n`); return err.exitCode; }
    process.stderr.write(`${err?.stack ?? err}\n`);
    return 1;
  }
}

/**
 * Inside a supervised session (CLAUDE_SUPERVISED_STEP is set) the CLI serves only what the step's role needs. The role
 * comes from the step's row in program.db, never from the environment: builder, reviewer and qa steps (and an unknown
 * step) get the read-only commands; a coordinator step also changes queued tasks (task update|cancel). The queue itself
 * comes from GitHub issues (#311): no one adds tasks here. init and config changes, ledger set, unpause, stop, start, run,
 * queue and task unblock stay with the owner/operator.
 * This holds against the session's own state dir (CLAUDE_SUPERVISED_STATE_DIR, or any when that is unset), reached by
 * any route: sameDir compares the folders' identity in the file system, so a link or a UNC loopback spelling such as
 * \\localhost\C$\... is still the session's own. A CLI run against another state dir, such as a test the session runs
 * with a scratch state dir, is not the session's program.
 */
function sessionFor(stateDir) {
  const step = process.env.CLAUDE_SUPERVISED_STEP;
  if (step === undefined) return null;
  const own = process.env.CLAUDE_SUPERVISED_STATE_DIR;
  return own && !sameDir(own, stateDir) ? null : { step, role: null };
}
const READ_ONLY = { status: true, health: true, events: true, task: ['show', 'list'], ledger: ['get'] };
const COORDINATOR_EXTRA = { task: ['update', 'cancel'] };
const allows = (table, cmd, sub) => table[cmd] === true || (Array.isArray(table[cmd]) && table[cmd].includes(sub));
export const sessionAllows = (role, cmd, sub) => allows(READ_ONLY, cmd, sub) || (role === 'coordinator' && allows(COORDINATOR_EXTRA, cmd, sub));

function refuseInSession(session, cmd, sub) {
  const role = session.role ?? 'unknown';
  const may = role === 'coordinator' ? 'the read-only commands (status, health, events, task show|list, ledger get) and task update|cancel'
    : 'only the read-only commands (status, health, events, task show|list, ledger get)';
  const which = session.tree ? `this process descends from the session of run ${session.tree.run} of step ${session.step} (pid ${session.tree.pid}), role ${role}`
    : `CLAUDE_SUPERVISED_STEP=${session.step}, role ${role}`;
  throw new UserError(`Refused: "${[cmd, sub].filter(Boolean).join(' ')}" is not available inside a supervised session ` +
    `(${which}). This step may use ${may}; init and config changes, ledger set, unpause, stop, ` +
    'start, run, queue and task unblock are for the owner or operator.');
}

/**
 * #311: tasks come from GitHub issues (lib/queue.mjs), so task add and request-plan are refused for everyone, the
 * operator included. A session that could never use them gets the session refusal first; the coordinator, which once
 * could, gets this one.
 */
const retired = (cmd, sub) => (cmd === 'task' && sub === 'add') || cmd === 'request-plan';
function refuseRetired(cmd, sub) {
  throw new UserError(`Refused: "${[cmd, sub].filter(Boolean).join(' ')}" is gone: tasks come from GitHub issues a founder labels runner ` +
    '(the label in config.json queueLabel); the supervisor imports them on its own. Run `node .claude/supervisor/supervisor.mjs queue` to import them now.');
}

/** The commands no session may use (init, ledger set, unpause, stop, start, run, queue, task unblock). */
const operatorOnly = (cmd, sub) => !sessionAllows('coordinator', cmd, sub);
/** The operator commands whose events record their caller (issue #58). */
const recordsCaller = (cmd, sub) => ['init', 'stop', 'unpause'].includes(cmd) || (cmd === 'ledger' && sub === 'set') || (cmd === 'task' && sub === 'unblock');
const openRunsWithPid = (store) => store.all(`SELECT r.id, r.step_id, r.pid, r.launch_id, s.role FROM runs r LEFT JOIN steps s ON s.id = r.step_id
  WHERE r.ended_at IS NULL AND r.pid IS NOT NULL ORDER BY r.id`);

/**
 * Who runs this command: pid, parent pid, the parent chain (pids and names, processAncestry), cwd, argv, the names
 * (never the values) of session variables in the environment (CLAUDE_SUPERVISED_*, CLAUDE_PROGRAM_*, CLAUDECODE),
 * the open run whose session this process descends from (its pid in the chain, and the pid's command line still the
 * run's or unreadable) and whether the supervisor holding the lock is in the chain.
 */
function callerOf(store, open) {
  const { chain: found, error } = processAncestry();
  // the command line read with the chain where there is one (Windows, Linux), else read now; an unreadable one counts
  const ours = (run, a) => (a.commandLine === undefined ? isOurProcess(run) !== false : !a.commandLine || (Boolean(run.launch_id) && a.commandLine.includes(run.launch_id)));
  let sessionAncestor = null;
  for (const a of found) {
    const run = open.find((r) => r.pid === a.pid);
    if (run && ours(run, a)) { sessionAncestor = { run: run.id, step: run.step_id, role: run.role ?? null, pid: run.pid }; break; }
  }
  const chain = found.map(({ pid, name }) => ({ pid, name })); // no command lines in the events
  const sup = store.supervisorRow()?.pid;
  return { pid: process.pid, ppid: process.ppid, chain, ...(error ? { chainError: tail(error, 300) } : {}), cwd: process.cwd(),
    argv: process.argv.slice(2).map((a) => tail(a, 300)),
    sessionVars: Object.keys(process.env).filter((k) => SESSION_VAR_PREFIXES.some((p) => k.toUpperCase().startsWith(p)) || k.toUpperCase() === 'CLAUDECODE').sort(),
    sessionAncestor, supervisorAncestor: Boolean(sup && chain.some((a) => a.pid === sup)) };
}

/**
 * For an operator command against this state dir: refuses it when the calling process descends from the session of
 * one of its open runs, whatever its environment says (issue #58), and records the refusal with the caller. Returns
 * the caller for the commands that record it (null for start and run when no open run has a pid: nothing to compare).
 */
function operatorCaller(store, cmd, sub) {
  if (!operatorOnly(cmd, sub)) return null;
  const open = openRunsWithPid(store);
  if (!open.length && !recordsCaller(cmd, sub)) return null;
  const caller = callerOf(store, open);
  if (caller.sessionAncestor) {
    store.event('warn', 'operator_command_refused', { command: [cmd, sub].filter(Boolean).join(' '), caller });
    refuseInSession({ step: String(caller.sessionAncestor.step), role: caller.sessionAncestor.role, tree: caller.sessionAncestor }, cmd, sub);
  }
  return caller;
}

async function dispatch({ pos, flags }) {
  const [cmd, sub, ...rest] = pos;
  if (!cmd || cmd === 'help' || flags.help || flags.h) { out(USAGE); return 0; }
  const stateDir = resolveStateDir(flags.stateDir);
  const session = sessionFor(stateDir);
  if (retired(cmd, sub) && !session) refuseRetired(cmd, sub);
  if (session && !retired(cmd, sub) && !sessionAllows(null, cmd, sub) && !sessionAllows('coordinator', cmd, sub)) refuseInSession(session, cmd, sub);
  if (cmd === 'init') return init(stateDir, flags);
  const cfg = loadConfig(stateDir);
  const store = openStore(stateDir);
  try {
    if (session) {
      session.role = /^\d+$/.test(session.step) ? store.get('SELECT role FROM steps WHERE id = ?', Number(session.step))?.role ?? null : null;
      if (retired(cmd, sub) && session.role === 'coordinator') refuseRetired(cmd, sub);
      if (!sessionAllows(session.role, cmd, sub)) refuseInSession(session, cmd, sub);
    }
    const caller = operatorCaller(store, cmd, sub);
    switch (cmd) {
      case 'start': return await start(stateDir, store, cfg, flags);
      case 'run': return await run(stateDir, store, cfg, flags);
      case 'status': return status(stateDir, store, cfg, flags);
      case 'stop': return stop(store, flags, caller, cfg);
      case 'health': {
        const h = health(stateDir, store, cfg);
        out(h.reason);
        const c = credentialStatus(store);
        if (c) out(c.line);
        return h.ok ? 0 : 1;
      }
      case 'unpause': {
        // Lifts what waits for the owner: a sign-in failure's pause and the sign-in-expiry stop (the owner signed in
        // again: the expiry read before is not held against launches until a session reports the new one). A usage
        // limit still in force stays; it lifts by itself.
        const timed = store.tx(() => {
          store.run('UPDATE supervisor SET owner_pause = NULL WHERE id = 1');
          const c = store.metaJson('credential');
          if (c?.expiresAt) store.setMeta('credential', { ...c, acknowledged: c.expiresAt });
          store.event('info', 'unpaused', { caller });
          return activePauses(store).find((p) => !p.owner) ?? null;
        });
        out(timed ? `unpaused; the ${timed.reason} pause until ${iso(timed.until)} stays (it lifts by itself)` : 'unpaused');
        return 0;
      }
      case 'task': return task(store, cfg, sub, rest, flags, session, caller);
      case 'ledger': return ledger(store, sub, rest, caller);
      case 'queue': return queue(store, cfg);
      case 'events': return events(store, flags);
      default: throw new UserError(`Unknown command ${cmd}.\n\n${USAGE}`);
    }
  } finally {
    store.close();
  }
}

function init(stateDir, flags) {
  if (!flags.config) throw new UserError('init needs --config <file|json>');
  const raw = readJsonArg(flags.config, '--config');
  const cfg = validateConfig(withDefaults(raw));
  const store = openStore(stateDir);
  try {
    const caller = operatorCaller(store, 'init');
    store.event('info', 'initialized', { caller });
  } finally {
    store.close();
  }
  writeFileSync(path.join(stateDir, 'config.json'), `${JSON.stringify({ ...raw, repoRoot: cfg.repoRoot }, null, 2)}\n`);
  out(`initialized ${stateDir} (PRs into ${cfg.base} of ${cfg.repo ?? 'no repo set'})`);
  return 0;
}

/**
 * Pins the supervisor and the harness: pin.mjs HARNESS_PATHS of the base branch (<remote>/<base> as last fetched, else
 * the local <base>) go into <state>/pinned/<sha>/,
 * and that copy's supervisor.mjs runs detached (`run`), logging to <state>/supervisor.log. Its reviewer and qa
 * sessions run in the same pinned folder. Waits until the new supervisor holds the lock (or has exited).
 */
async function start(stateDir, store, cfg, flags) {
  const h = health(stateDir, store, cfg);
  if (h.ok) throw new UserError(`A supervisor is already running (${h.reason}); stop it first.`, 3);
  const sb = cfg.base;
  const sha = revParse(cfg.repoRoot, `refs/remotes/${cfg.remote}/${sb}`) ?? revParse(cfg.repoRoot, `refs/heads/${sb}`);
  if (!sha) throw new UserError(`The base branch ${sb} exists neither on ${cfg.remote} nor locally; fetch it first.`);
  const dir = pinTree(cfg.repoRoot, sha, stateDir);
  const script = path.join(dir, '.claude', 'supervisor', 'supervisor.mjs');
  if (!existsSync(script)) throw new UserError(`${sb} at ${sha} has no .claude/supervisor/supervisor.mjs to run (pinned in ${dir}).`);
  const logFile = path.join(stateDir, 'supervisor.log');
  appendFileSync(logFile, `\n[start ${new Date().toISOString()}] pinned ${sha} (${sb}) in ${dir}\n`);
  const args = [script, 'run', '--state-dir', stateDir, ...(flags.untilIdle ? ['--until-idle'] : []), ...(flags.tickMs ? ['--tick-ms', String(flags.tickMs)] : [])];
  // the state dir goes as --state-dir; a supervisor started from inside a session carries none of its variables
  const child = spawnDetached(process.execPath, args, { cwd: cfg.repoRoot, env: envWithout(process.env, ['CLAUDE_SUPERVISED_']), outFile: logFile });
  if (!child.pid) throw new UserError(`Could not start ${process.execPath} ${script}; see ${logFile}.`, 1);
  let exited = null;
  child.on('exit', (code) => { exited = code ?? -1; });
  for (const end = Date.now() + 30_000; Date.now() < end && exited === null;) {
    if (readLock(stateDir)?.pid === child.pid) {
      out(`started the pinned supervisor (pid ${child.pid}): ${sb} at ${sha.slice(0, 10)}, ${script}; log ${logFile}`);
      return 0;
    }
    await sleep(100);
  }
  throw new UserError(`The pinned supervisor ${exited === null ? 'did not take the lock within 30 s' : `exited with ${exited}`}; ` +
    `see ${logFile}:\n${tail(existsSync(logFile) ? readFileSync(logFile, 'utf8') : '', 1500)}`, exited === 3 ? 3 : 1);
}

async function run(stateDir, store, cfg, flags) {
  const bin = cfg.claudeBin[0];
  if (path.isAbsolute(bin) && !existsSync(bin)) throw new UserError(`claudeBin ${bin} does not exist; set claudeBin in config.json.`);
  const token = acquireLock(stateDir, store, cfg);
  const engine = new Engine({ store, cfg, stateDir, token });
  const onSignal = () => { releaseLock(stateDir, store, token); process.exit(130); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    return await engine.loop({ once: Boolean(flags.once), maxTicks: Number(flags.maxTicks) || 0, untilIdle: Boolean(flags.untilIdle),
      tickMs: Number(flags.tickMs) || cfg.tickMs });
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    releaseLock(stateDir, store, token);
  }
}

/** The sign-in expiry the last session reported (meta.credential): a line for status and health, and a warning under 24 h. */
function credentialStatus(store) {
  const c = store.metaJson('credential');
  if (!c?.expiresAt) return null;
  const left = c.expiresAt - now();
  const hours = (left / 3_600_000).toFixed(1);
  const line = `credential: the Claude sign-in expires ${iso(c.expiresAt)} (${left > 0 ? `in ${hours} h` : 'expired'}; reported by a session ${iso(c.at)})`;
  const warning = left >= 24 * 3_600_000 ? null : left <= 0 ? 'WARNING: the Claude sign-in has expired: sign in again (claude /login), then run unpause'
    : `WARNING: the Claude sign-in expires in ${hours} h: sign in again (claude /login) before then${credentialStops(c) ? '; no new sessions start until a session reports a later expiry (or unpause)' : ''}`;
  return { expiresAt: iso(c.expiresAt), hoursLeft: Number(hours), warning, line };
}

function status(stateDir, store, cfg, flags) {
  const sup = store.supervisorRow();
  const h = health(stateDir, store, cfg);
  const tasks = store.tasks();
  const open = store.all(`SELECT r.id, r.step_id, r.run_no, r.mode, r.pid, r.started_at, s.task_id, s.role, s.purpose
    FROM runs r JOIN steps s ON s.id = r.step_id WHERE r.ended_at IS NULL ORDER BY r.id`);
  const usage = store.metaJson('usage');
  const escalations = store.all("SELECT ts, task_id, detail FROM events WHERE type = 'owner_escalation' ORDER BY id DESC LIMIT 10")
    .map((e) => ({ ts: e.ts, task: e.task_id, ...parseJson(e.detail, {}) }));
  const harness = store.metaJson('harness');
  const cred = credentialStatus(store);
  const pauses = activePauses(store);
  const data = {
    supervisor: { running: h.ok, detail: h.reason, pid: sup.pid, heartbeatAt: sup.heartbeat_at, stopRequested: sup.stop_requested },
    harness,
    credential: cred ? { expiresAt: cred.expiresAt, hoursLeft: cred.hoursLeft, warning: cred.warning } : null,
    pause: pauses[0] ? { until: pauses[0].until, reason: pauses[0].reason } : null, // an owner pause first
    pauses: pauses.map((p) => ({ reason: p.reason, until: p.until, owner: p.owner })),
    usage,
    tasks: tasks.map((t) => ({ id: t.id, status: t.status, attempt: t.attempt, waitingOn: t.waiting_on, resumeTo: t.resume_to, blockedKind: t.blocked_kind,
      blockedReason: t.blocked_reason, branch: t.branch, pr: t.pr, integratedSha: t.integrated_sha })),
    openRuns: open,
    ownerEscalations: escalations,
  };
  if (flags.json) { out(JSON.stringify(data, null, 2)); return 0; }
  out(`supervisor: ${h.reason}`);
  if (harness) {
    out(`harness: ${String(harness.sha).slice(0, 10)} pinned in ${harness.dir} (reviewer and qa run there; ` +
      `${harness.supervisorPinned ? 'supervisor code pinned too' : `supervisor code from ${harness.supervisor}`})`);
  }
  if (cred) out(cred.line);
  if (cred?.warning) out(cred.warning);
  for (const p of pauses) out(pauseLine(p, iso));
  if (usage) out(`usage: ${usage.utilization ?? '?'} (${usage.status ?? '?'}), resets ${usage.resetsAt ? iso(usage.resetsAt * 1000) : '?'}`);
  out(`tasks (${tasks.length}):`);
  for (const t of tasks) {
    const extra = t.status === 'PENDING' && t.waiting_on?.length ? ` waiting on ${t.waiting_on.join(', ')}`
      : t.status === 'READY' && t.resume_to ? ` continues at ${t.resume_to}`
      : t.blocked_reason ? ` ${t.blocked_kind}: ${tail(t.blocked_reason, 160).replace(/\s+/g, ' ')}` : t.integrated_sha ? ` @ ${t.integrated_sha.slice(0, 10)}` : '';
    out(`  ${t.id.padEnd(24)} ${t.status.padEnd(19)} attempt ${t.attempt}${extra}`);
  }
  if (open.length) out('open runs:');
  for (const r of open) out(`  step ${r.step_id} ${r.role}/${r.purpose} ${r.task_id ?? ''} run ${r.run_no} (${r.mode}) pid ${r.pid ?? '?'} since ${iso(r.started_at)}`);
  if (escalations.length) out('owner escalations:');
  for (const e of escalations) out(`  ${e.task ?? '-'}: ${e.item} — ${e.recommendation ?? ''}`);
  return 0;
}

function stop(store, flags, caller = null, cfg = {}) {
  store.run('UPDATE supervisor SET stop_requested = ? WHERE id = 1', flags.now ? 2 : 1);
  store.event('info', 'stop_requested', { now: Boolean(flags.now), caller });
  if (flags.now) {
    const n = interruptRuns(store, 'stop --now', { procs: cfg.processCleanup !== false });
    out(`stop --now: ${n} run(s) killed and marked interrupted (resumed by the next run)`);
  } else out('stop requested: no new launches; the supervisor exits when its running sessions end');
  return 0;
}

/** A devflow task may change harness files (.claude/, workflows, CLAUDE.md) without an owner block: only the owner/operator gives or edits one. */
function refuseDevflowInSession(session, id) {
  if (session) {
    throw new UserError(`Refused inside a supervised session: only the owner or operator gives a task kind "devflow" or changes one ` +
      `(${id}); a devflow task may change harness files without an owner review.`);
  }
}

function task(store, cfg, sub, rest, flags, session = null, caller = null) {
  switch (sub) {
    case 'update': {
      const [id] = rest;
      if (typeof flags.json !== 'string') throw new UserError('task update <id> --json <patch>');
      const patch = normalizePatch(readJsonArg(flags.json, '--json'));
      store.tx(() => {
        const t = store.task(id);
        if (!t) throw new UserError(`No task ${id}.`, 1);
        if (patch.kind === 'devflow' || t.kind === 'devflow') refuseDevflowInSession(session, id);
        if (['INTEGRATED', 'CANCELLED'].includes(t.status)) throw new UserError(`Task ${id} is ${t.status}; a finished task is not changed.`);
        if (patch.deps) checkDeps(store.tasks().map((x) => (x.id === id ? { ...x, deps: patch.deps } : x)));
        if (!store.updateTaskIf(id, t.status, patch)) throw new UserError(`Task ${id} changed while it was being updated; try again.`);
        store.event('info', 'task_updated', { task: id, fields: Object.keys(patch) });
      });
      out(`updated ${id}`);
      return 0;
    }
    case 'show': {
      const [id] = rest;
      const t = store.task(id);
      if (!t) throw new UserError(`No task ${id}.`, 1);
      const steps = store.steps('task_id = ?', id).map((s) => ({ ...s, prompt: undefined,
        runs: store.all('SELECT id, run_no, mode, session_id, pid, started_at, ended_at, classification, cost_usd FROM runs WHERE step_id = ? ORDER BY id', s.id) }));
      out(JSON.stringify({ ...t, steps }, null, 2));
      return 0;
    }
    case 'list': {
      const tasks = store.tasks();
      if (flags.json) { out(JSON.stringify(tasks, null, 2)); return 0; }
      for (const t of tasks) out(`${t.id.padEnd(24)} ${t.status.padEnd(19)} ${t.title}`);
      return 0;
    }
    case 'cancel': {
      const gh = makeGh(cfg); // #311: the issue claim is released with the task
      const { task: t, runs, killed, release } = cancelTask(store, rest[0], { procs: cfg.processCleanup !== false, cfg, gh });
      out(`cancelled ${t.id}${runs ? ` (${runs} session(s) ended, ${killed} killed)` : ''}`);
      if (release?.ok) out('claim released');
      else if (release) out(`claim release failed: ${release.error} (the supervisor tries again on its next queue pass)`);
      return 0;
    }
    case 'unblock': return unblock(store, rest[0], flags.note, caller);
    default: throw new UserError('task update|show|list|cancel|unblock');
  }
}

/**
 * A blocked task released its lanes, so it goes back through READY, the supervisor's only way into the active states,
 * where the lane and file check runs: resume_to says where it continues once no active task conflicts with it.
 */
function unblock(store, id, note, caller = null) {
  if (!note || note === true) throw new UserError('task unblock <id> --note <text>');
  const { to, resumeTo } = store.tx(() => {
    const t = store.task(id);
    if (!t) throw new UserError(`No task ${id}.`, 1);
    if (!['BLOCKED', 'ENGINEERING_BLOCKED', 'CLAIMED_ELSEWHERE'].includes(t.status)) throw new UserError(`Task ${id} is ${t.status}, not blocked.`);
    if (t.status === 'CLAIMED_ELSEWHERE') {
      // #311: the runner never started it (the claim was someone else's): it goes back to READY and starts afresh.
      if (!store.updateTaskIf(id, t.status, { status: 'READY', resume_to: null, blocked_kind: null, blocked_reason: null, blocked_from: null })) {
        throw new UserError(`Task ${id} changed while it was being unblocked; try again.`);
      }
      store.event('info', 'task_status', { task: id, from: t.status, to: 'READY', note, caller });
      return { to: 'READY', resumeTo: null };
    }
    const lastBuild = store.steps("task_id = ? AND role = 'builder' AND status NOT IN ('cancelled', 'superseded')", id).at(-1);
    const reset = t.status === 'ENGINEERING_BLOCKED' ? { attempt: 0, conflict_attempts: 0 } : {};
    const target = resumeTarget(t, lastBuild, Boolean(t.worktree && existsSync(t.worktree)));
    const patch = target === 'REWORK_REQUIRED'
      ? { findings: `The task was ${t.status} (${t.blocked_kind}): ${tail(t.blocked_reason, 3000)}\n\nNote from the owner/operator: ${note}` } : {};
    const status = target === 'PENDING' ? 'PENDING' : 'READY';
    if (target === 'REVIEWING') store.run("UPDATE steps SET status = 'superseded' WHERE task_id = ? AND role IN ('reviewer', 'qa') AND sha = ?", id, t.reviewed_sha);
    // An unblock is the owner's review of a harness change: exactly those files with that content pass from now on.
    if (t.harness_fp) patch.harness_ok_fp = t.harness_fp;
    const changed = store.updateTaskIf(id, t.status, { ...reset, ...patch, status, resume_to: status === 'READY' ? target : null, blocked_kind: null,
      blocked_reason: null, blocked_from: null, triage_needed: 0 });
    if (!changed) throw new UserError(`Task ${id} changed while it was being unblocked; try again.`);
    store.deleteMeta(`cooldown:${id}`); // a person's unblock gives transient failures their automatic cool-downs again (issue #62)
    store.event('info', 'task_status', { task: id, from: t.status, to: status, ...(status === 'READY' ? { resumeTo: target } : {}), note, caller });
    return { to: status, resumeTo: status === 'READY' ? target : null };
  });
  out(`unblocked ${id} -> ${to}${resumeTo ? ` (continues at ${resumeTo} once no active task shares its lanes or files)` : ''}`);
  return 0;
}

/**
 * One import of the GitHub queue (lib/queue.mjs), as the supervisor's tick phase `queue` does it: one line per imported,
 * updated, requeued, skipped, refused (problems) and cancelled issue, then a total. Exit 1 when the issue list itself fails.
 */
function queue(store, cfg) {
  let r;
  try { r = importQueue(store, cfg, makeGh(cfg)); } catch (err) {
    if (err instanceof GhError) throw new UserError(`queue: ${err.message}; nothing was changed.`, 1);
    throw err;
  }
  for (const id of r.imported) out(`imported ${id}`);
  for (const id of r.updated) out(`updated ${id}`);
  for (const id of r.requeued) out(`requeued ${id}`);
  for (const s of r.skipped) out(`skipped #${s.issue}: ${s.reason}`);
  for (const p of r.problems) out(`problems #${p.issue}: ${p.problems.join('; ')}`);
  for (const c of r.cancelled) out(`cancelled ${c.task} (#${c.issue}): ${c.reason}`);
  out(`queue: ${r.imported.length} imported, ${r.updated.length} updated, ${r.requeued.length} requeued, ${r.skipped.length} skipped, ${r.problems.length} with problems, ` +
    `${r.cancelled.length} cancelled`);
  return 0;
}

function ledger(store, sub, rest, caller = null) {
  const [key, value] = rest;
  if (sub === 'get') {
    const v = store.ledgerGet(key);
    if (!v) return 1;
    out(JSON.stringify(v));
    return 0;
  }
  if (sub === 'set') {
    if (!key || value === undefined) throw new UserError('ledger set <key> <json>');
    const ok = store.ledgerSet(key, readJsonArg(value, 'the ledger value'));
    store.event('info', 'ledger_set', { key, recorded: ok, caller });
    out(ok ? `recorded ${key}` : `${key} already recorded (unchanged)`);
    return 0;
  }
  throw new UserError('ledger get <key> | ledger set <key> <json>');
}

function events(store, flags) {
  const n = Number(flags.tail) || 50;
  const rows = store.all('SELECT * FROM events ORDER BY id DESC LIMIT ?', n).reverse();
  if (flags.json) { out(JSON.stringify(rows.map((r) => ({ ...r, detail: parseJson(r.detail, r.detail) })), null, 2)); return 0; }
  for (const r of rows) out(`${iso(r.ts)} ${r.level.padEnd(5)} ${r.type.padEnd(22)} ${r.task_id ?? '-'} ${eventText(r.detail)}`);
  return 0;
}
