// The supervisor's tick loop: task state machine, step/run lifecycle, recovery, integration. Level-triggered: every
// tick re-reads the database and moves each task forward from what is recorded, so a restart at any point continues
// from the database (and git), never from memory. Side effects (push, PR, merge) are checked against
// the ledger and the real system before they run and recorded in the ledger right after.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE_DISALLOWED_TOOLS, defaultTempRoot, TEMP_ROOT_MAX, tempDepthProblem, tempFolderName, tempRootProblem, WEB_TOOLS } from './config.mjs';
import { branchExists, changedPaths, commitCount, currentBranch, git, gitDir, isAncestor, porcelain, push, remoteRef,
  remoteSha, revParse, taskPushRef } from './git.mjs';
import { activePauses, CREDENTIAL_WARN_MS, credentialStops, FOREVER } from './pause.mjs';
import { pinnedRoot, pinTree } from './pin.mjs';
import { cleanupRun, cleanupRunAsync, ProcessScanner, recordOwnership, sweepAsync } from './owned.mjs';
import { commandLineOf, gitBashDirs, killTree, pidAlive, processInfo, runCommand, spawnDetached, withGitBash } from './proc.mjs';
import { render, taskBlock } from './prompts.mjs';
import { loadSchema, validate } from './schema.mjs';
import { classify, expiryMs, extractOutput, limitResetAt, NOT_COUNTED, parseRunFile, usageFrom } from './stream.mjs';
import { ACTIVE, BLOCKED_STATES, checksVerdict, conflicts, isHarnessPath, isIssueDep, resumeTarget } from './tasks.mjs';
import { makeGh } from './gh.mjs';
import { importQueue } from './queue.mjs';
import { claimIdleMs, claimIssue, claimState, describeClaim, GhError, heartbeatClaim, interfacesFor, issueComments, openPRs, overlapReport, parseScope, postComment,
  prBody, readIssue, releaseClaim, renderScope, specMessage, subsystemsFor, verifyClaim, withoutClosingKeywords }
  from '../../../scripts/dev/devflow-lib.mjs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { isPermanent, isTransient } from './transient.mjs';
import { envWithout, errorText, eventText, failureLines, fault, iso, now, parseJson, raiseEffort, SESSION_VAR_PREFIXES, sha256, sleep, stripAnsi, tail, UserError, uuid } from './util.mjs';

export const SUPERVISOR_PATH = fileURLToPath(new URL('../supervisor.mjs', import.meta.url));
const WRITER_LOCK = 'claude-writer.json';
const WRITER_LOCK_STALE_MS = (Number(process.env.CLAUDE_WRITER_LOCK_STALE_MIN) || 60) * 60_000;
const RUNNABLE = ['READY', 'BUILDING', 'REWORK_REQUIRED', 'REVIEWING', 'ACCEPTED', 'INTEGRATING'];
/** Wait assumed for a usage limit whose reset time is unknown (no limited rate_limit_event, no time in the text). */
const UNKNOWN_LIMIT_WAIT_SEC = 1800;
const short = (sha) => String(sha ?? '').slice(0, 10);
/**
 * Variables no session, check or npm install gets, whoever set them: the session variables (SESSION_VAR_PREFIXES) and
 * the context meter's thresholds (CLAUDE_CTX_*): they reach every test run a session starts, and the repo's
 * context-meter tests expect the default thresholds (issue #47). The supervisor itself never adds a variable that
 * changes how the repo's tests behave.
 */
const NOT_INHERITED = [...SESSION_VAR_PREFIXES, 'CLAUDE_CTX_'];
/**
 * A builder that returned "blocked" because it handed off for context (the meter's handoff notice, a context limit):
 * not a blocker. Supervised sessions auto-compact and the supervisor recovers them, so the run counts as context
 * exhaustion: a fresh run with the recovery brief (issue #47). The reason or the summary, each read on its own, must
 * say so: a context limit (limit, window, ceiling, out of context); the context meter as what stopped it (it reported
 * or reached something, or the session stopped per the meter); a token count ("152k tokens", as the meter's notices
 * give it) with a stop, a handoff, the ceiling or the handoff target; or a handoff because of context. "token",
 * "handoff", "context" and the meter alone are ordinary words here (enrollment tokens, staff handoff, the hooks'
 * handoff and context-meter tests): a real block, and an owner question is never read as one. The builder's reason goes
 * into the run_classified event and, when the run budget runs out, into the task's blocked reason.
 */
const CONTEXT_LIMIT = /\bcontext[ -](?:limit|window|ceiling|exhaust\w*)|\bout of context\b|\bcontext (?:is |was )?(?:full|exhausted|running (?:out|low))/i;
const METER_STOP = /\bcontext[ -]meter\b[^.;:\n]*\b(?:reported|reached)\b|\b(?:per|by|because of|due to) the (?:context[ -])?meter\b/i;
const TOKEN_COUNT = /\b\d[\d,.]*\s?k?\s?tokens\b/i;
const STOPPED = /\bhand(?:ed|ing|s)?[ -]?off\b|\bstop(?:ped|ping|s)?\b|\bceiling\b|\bhandoff target\b/i;
const HANDED_OFF = /\bhand(?:ed|ing|s)?[ -]?off\b/i;
const FOR_CONTEXT = /\b(?:for|because of|due to) (?:the )?context\b(?![ -]meter)/i;
const saysContext = (f) => CONTEXT_LIMIT.test(f) || METER_STOP.test(f) || (TOKEN_COUNT.test(f) && STOPPED.test(f))
  || (HANDED_OFF.test(f) && FOR_CONTEXT.test(f));
export function contextHandoff(role, output) {
  if (role !== 'builder' || output?.status !== 'blocked' || output.blockedKind === 'owner') return false;
  return [output.blockedReason, output.summary].some((f) => saysContext(String(f ?? '')));
}
/** What a builder that handed off for context said (its blockedReason, else its summary), shortened. */
const handoffSaid = (output) => tail(String(output?.blockedReason || output?.summary || ''), 1000);
/** Every prompt starts with the SUPERVISED MODE paragraph (the agent files key on it): a note goes right after it. */
export function withNote(prompt, note) {
  const text = String(prompt ?? '');
  const body = text.startsWith('SUPERVISED MODE') ? text : `SUPERVISED MODE.\n\n${text}`;
  const cut = body.indexOf('\n\n');
  return cut < 0 ? `${body.trimEnd()}\n\n${note}\n` : `${body.slice(0, cut)}\n\n${note}${body.slice(cut)}`;
}
const label = (cmd) => (Array.isArray(cmd) ? cmd.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ') : String(cmd));
const normPath = (p) => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
const samePath = (a, b) => normPath(a) === normPath(b);
const isUnder = (p, root) => normPath(p).startsWith(normPath(root) + path.sep);

/** True / false when the pid's command line could be read (it carries the run's session id), null when unknown. */
export function isOurProcess(run) {
  const line = commandLineOf(run.pid);
  if (!line) return null;
  return Boolean(run.launch_id) && line.includes(run.launch_id);
}

/** Kills a run's process tree when its pid is alive and still the run's (a freed pid is never killed). */
export function killRunTree(run) {
  if (!run?.pid || !pidAlive(run.pid) || isOurProcess(run) === false) return false;
  killTree(run.pid);
  return true;
}

/**
 * The run's recorded processes are killed (lib/owned.mjs). This never throws: a failure becomes a process_cleanup
 * event. Returns the cleaned list, or null when the run had already been cleaned or its cleanup was put off (the
 * process table could not be read; a sweep tries again).
 */
export function cleanupRunProcs(store, run, reason, opts = {}) {
  try { return cleanupRun(store, run, reason, opts); } catch (err) {
    cleanupFailed(store, run, reason, err);
    return null;
  }
}

/** cleanupRunProcs through the supervisor's ProcessScanner (opts.scanner). The run is claimed before this returns. */
export async function cleanupRunProcsAsync(store, run, reason, opts) {
  try { return await cleanupRunAsync(store, run, reason, opts); } catch (err) {
    cleanupFailed(store, run, reason, err);
    return null;
  }
}

function cleanupFailed(store, run, reason, err) {
  try { store.event('error', 'process_cleanup', { step: run.step_id, run: run.id, reason, error: tail(String(err?.stack ?? err), 2000), processes: [] }); } catch { /* the store is gone */ }
}

/** True when the cleanup already killed the run's session, or found it gone: no fallback tree kill on that pid (it may be reused). */
const sessionHandled = (run, cleaned) => Boolean(run?.pid && cleaned?.some((p) => p.pid === Number(run.pid) && ['killed', 'gone'].includes(p.result)));

/** A task step that a cancel has to stop (coordinator steps about a task are not: a triage session may be the canceller). */
const cancelledFor = (step, task) => task?.status === 'CANCELLED' && step?.role !== 'coordinator';

/**
 * stop --now from the CLI: every open run is marked interrupted (resumable, not counted), then killed: its recorded
 * processes (`procs`, config processCleanup) and the session's tree when that cleanup did not end the session. The
 * loop does the same with markInterrupted and its own scanner (Engine.interruptOpenRuns).
 */
export function interruptRuns(store, reason, { procs = true } = {}) {
  // The cleanup is claimed in the transaction that ends the run, so a running supervisor's sweep sees a fresh claim
  // and leaves the run to this cleanup. Without it, the sweep could take the run between the two steps.
  const open = markInterrupted(store, reason, { claim: procs });
  for (const r of open) {
    const cleaned = procs ? cleanupRunProcs(store, r, `interrupted (${reason})`, { claimed: Boolean(r.claimed) }) : null;
    if (!sessionHandled(r, cleaned)) killRunTree(r);
  }
  return open.length;
}

/** The first half of stop --now: every open run ends as interrupted and its step is requeued (or cancelled). Returns the runs. */
export function markInterrupted(store, reason, { claim = false } = {}) {
  const open = store.all('SELECT * FROM runs WHERE ended_at IS NULL');
  store.tx(() => {
    for (const r of open) {
      if (!store.run("UPDATE runs SET ended_at = ?, classification = 'interrupted' WHERE id = ? AND ended_at IS NULL", now(), r.id)) continue;
      // claim: the caller cleans this run's processes next (`claimed` on the returned run). If it dies first, the
      // claim goes stale and a sweep cleans the run.
      if (claim) r.claimed = Boolean(store.run('UPDATE runs SET procs_cleaned_at = ? WHERE id = ? AND procs_cleaned_at IS NULL', now(), r.id));
      const sid = parseRunFile(r.out_file).init?.session_id ?? null;
      const step = store.step(r.step_id);
      if (step?.status === 'running' && cancelledFor(step, step.task_id ? store.task(step.task_id) : null)) {
        store.updateStep(step.id, { status: 'cancelled', ended_at: now() });
      } else if (step?.status === 'running') {
        store.updateStep(step.id, { status: 'queued', session_id: sid ?? step.session_id, next_mode: sid || step.session_id ? 'resume' : 'fresh',
          next_prompt: sid || step.session_id ? render('continue') : null, next_run_at: 0 });
      }
      store.event('warn', 'run_interrupted', { task: step?.task_id ?? null, step: r.step_id, run: r.id, pid: r.pid, reason });
    }
  });
  return open;
}

/**
 * Inside the caller's transaction: every open run of the task's steps (coordinator steps aside) ends as `cancelled`, every
 * queued or running step is cancelled, one run_cancelled event per run. Returns the runs that were open: the caller kills
 * their sessions after the commit. Used by task cancel and by a lost issue claim (Engine.loseClaim).
 */
function cancelTaskSteps(store, id) {
  const ofTask = "step_id IN (SELECT id FROM steps WHERE task_id = ? AND role != 'coordinator')";
  const open = store.all(`SELECT * FROM runs WHERE ended_at IS NULL AND ${ofTask}`, id);
  store.run(`UPDATE runs SET ended_at = ?, classification = 'cancelled' WHERE ended_at IS NULL AND ${ofTask}`, now(), id);
  store.run("UPDATE steps SET status = 'cancelled', ended_at = ? WHERE task_id = ? AND role != 'coordinator' AND status IN ('queued', 'running')", now(), id);
  for (const r of open) store.event('warn', 'run_cancelled', { task: id, step: r.step_id, run: r.id, pid: r.pid });
  return open;
}

/**
 * task cancel, as one transaction with compare-and-set on the status: the task becomes CANCELLED, every open run of its
 * steps ends as `cancelled` and every queued or running step is cancelled, never requeued. The sessions are killed
 * (tree) after the commit; the engine also kills a session it launched once its run reads cancelled.
 */
export function cancelTask(store, id, { procs = true, cfg = null, gh = null } = {}) {
  const { task, runs } = store.tx(() => {
    const t = store.task(id);
    if (!t) throw new UserError(`No task ${id}.`, 1);
    if (['INTEGRATING', 'INTEGRATED', 'CANCELLED'].includes(t.status)) throw new UserError(`Task ${id} is ${t.status} and cannot be cancelled.`);
    if (!store.updateTaskIf(id, t.status, { status: 'CANCELLED' })) throw new UserError(`Task ${id} changed while it was being cancelled; try again.`);
    const open = cancelTaskSteps(store, id);
    store.event('info', 'task_status', { task: id, from: t.status, to: 'CANCELLED' });
    return { task: t, runs: open };
  });
  let killed = 0;
  for (const r of runs) {
    const cleaned = procs ? cleanupRunProcs(store, r, 'cancelled (task cancel)') : null;
    if (sessionHandled(r, cleaned)) killed += cleaned.some((p) => p.pid === Number(r.pid) && p.result === 'killed') ? 1 : 0;
    else if (killRunTree(r)) killed++;
  }
  // #311: the issue claim goes with the task; a failure is one release_error and the engine's tick tries again
  let release = null;
  if (gh) {
    release = releaseTaskClaim(store, cfg, gh, id);
    if (release && !release.ok) store.event('warn', 'release_error', { task: id, issue: task.issue, error: release.error, caller: 'task cancel' });
  }
  return { task, runs: runs.length, killed, release };
}

/** `--repo <owner/name>` for every gh pr call when the repo is known (#311): gh never guesses it from the cwd. */
export const repoArgs = (cfg) => (cfg?.repo ? ['--repo', cfg.repo] : []);

/**
 * Releases the issue claim of a CANCELLED task (#311): a release marker naming the claim (devflow-lib releaseClaim:
 * unassigned and the in-progress label dropped when no live claim is left), then in one transaction the claim columns are
 * cleared, the ledger claim:<id> is deleted and one claim_released event is written. Returns null when there is nothing
 * to release (another status, no claim, no issue), { ok: true } once released, { ok: false, error }
 * on a gh error (nothing changed here: the caller tries again). Never throws for gh. Reused for merged and closed PRs.
 */
export function releaseTaskClaim(store, cfg, gh, id, { reason = 'cancelled', status = 'CANCELLED' } = {}) {
  const t = store.task(id);
  if (!t || t.status !== status || t.claim_comment_id == null || t.issue == null) return null;
  const claim = Number(t.claim_comment_id);
  let edited;
  try {
    ({ edited } = releaseClaim(gh, { slug: cfg.repo, issue: Number(t.issue), claim: { id: claim, nonce: t.claim_nonce }, login: t.claim_login, reason }));
  } catch (err) {
    return { ok: false, error: errorText(String(err?.message ?? err), 1000) };
  }
  store.tx(() => {
    if (!store.updateTaskIf(id, status, { claim_comment_id: null, claim_nonce: null, claim_login: null, claim_beat_at: null })) return;
    store.ledgerDelete(`claim:${id}`);
    store.event('info', 'claim_released', { task: id, issue: t.issue, claim, reason, ...(edited ? {} : { issueEdit: 'failed' }) });
  });
  return { ok: true };
}

/** The gh operation a GhError names ("gh pr ready failed: ..." -> "pr ready"; B3c-S4b). */
const ghOp = (err) => /^gh (.+?) failed: /.exec(String(err?.message ?? ''))?.[1] ?? 'a call';
/** A GhError's message without its "gh <op> failed: " prefix. */
const ghDetail = (msg) => String(msg).replace(/^gh .+? failed: /, '');
const GH_FIX = "Fix the gh sign-in, the token's rights or the repo, then run task unblock.";

/** Thrown before a side effect when another supervisor has taken the lock: this one stops and touches nothing more. */
export class LockLost extends Error {
  constructor() { super('another supervisor holds the lock now'); }
}

export class Engine {
  constructor({ store, cfg, stateDir, token = null }) {
    this.store = store;
    this.cfg = cfg;
    this.stateDir = stateDir;
    this.token = token;
    this.runsDir = path.join(stateDir, 'runs');
    this.tmpDir = path.join(stateDir, 'tmp'); // the supervisor's own scratch files (PR and comment bodies)
    // the sessions' and checks' private TEMP folders: outside the repo and any .git dir (issue #44)
    this.tempRoot = cfg.tempRoot ?? defaultTempRoot(stateDir);
    this.children = new Map(); // run id -> {exited, code} for runs this process spawned
    this.watch = new Map(); // run id -> {size, lastGrowth, offset, rest}
    this.noted = new Set();
    this.integrationJob = null;
    this.stopRequested = false;
    this.exitCode = null;
    this.lost = false; // the supervisor row no longer carries this.token: another instance took over
    // dev-64 (lib/owned.mjs): process ownership and cleanup at run end, through one persistent scan helper
    this.procsOn = cfg.processCleanup !== false;
    this.scanner = null; // ProcessScanner: its helper starts with the loop (or on first use), closed when the loop ends
    this.scannedAt = 0; // last ownership scan of the open runs' processes
    this.cleanups = []; // run cleanups in flight: the tick awaits all of them before it launches anything
    this.sweepReason = 'found ended after a supervisor restart'; // the first sweep's reason; later ones: 'ended without a cleanup'
  }

  // ---- lifecycle --------------------------------------------------------------------------------------------------
  start() {
    // config validation checks a configured tempRoot; the default follows this process's temp folder, checked here
    const bad = tempRootProblem(this.tempRoot, this.cfg);
    if (bad) {
      throw new UserError(`Refused: the root of the sessions' temp folders ${bad}${this.cfg.tempRoot ? '' : ' (the default, under this process\'s temp folder)'}; ` +
        'set tempRoot in config.json to an absolute folder outside the repo and any .git directory.');
    }
    // too deep for the tests a session runs on Windows: a warning, not a refusal, since the default follows this
    // process's TEMP (the supervisor's own tests run under deep private ones); the operator sets a shorter tempRoot
    const deep = tempDepthProblem(this.tempRoot);
    if (deep) this.store.event('warn', 'temp_root_too_deep', { root: this.tempRoot, length: this.tempRoot.length, max: TEMP_ROOT_MAX, problem: deep });
    mkdirSync(this.runsDir, { recursive: true });
    mkdirSync(this.tmpDir, { recursive: true });
    this.harnessDir();
    this.reconcile();
  }

  /**
   * Where reviewer and qa sessions run: a pinned copy of the harness (pin.mjs HARNESS_PATHS), never the branch under
   * review. Started by `start`, this supervisor runs from <state>/pinned/<sha>/ itself and that folder is the harness;
   * started with `run` from a checkout, it pins the base branch's harness now (baseTip). Fixed for the life of the process.
   */
  harnessDir() {
    if (this.harness && existsSync(this.harness.dir)) return this.harness.dir;
    const own = path.resolve(SUPERVISOR_PATH, '..', '..', '..'); // <dir>/.claude/supervisor/supervisor.mjs -> <dir>
    const supervisorPinned = samePath(path.dirname(own), pinnedRoot(this.stateDir));
    let sha = path.basename(own);
    let dir = own;
    if (!supervisorPinned) {
      sha = this.baseTip();
      if (!sha) throw new UserError(`The base branch ${this.cfg.base} exists neither on ${this.cfg.remote} nor locally, so its harness cannot be pinned.`);
      dir = pinTree(this.cfg.repoRoot, sha, this.stateDir);
    }
    this.harness = { sha, dir, supervisor: SUPERVISOR_PATH, supervisorPinned, at: now() };
    this.store.setMeta('harness', this.harness);
    this.store.event('info', 'harness_pinned', { sha, dir, supervisorPinned });
    return dir;
  }

  async loop({ once = false, maxTicks = 0, untilIdle = false, tickMs = this.cfg.tickMs } = {}) {
    this.start();
    const hb = setInterval(() => this.heartbeat(), Math.max(200, Math.min(10_000, tickMs)));
    hb.unref?.();
    try {
      // the scan helper starts while the first tick prepares its launches: the first run's first scan does not wait for it
      if (this.procsOn) this.procScanner().warm();
      for (let ticks = 1; ; ticks++) {
        await this.tick();
        if (this.exitCode != null) break;
        if (once || (maxTicks && ticks >= maxTicks)) break;
        if (untilIdle && this.isIdle()) break;
        // auth_expiring can still lift by itself while sessions run (a later result with a later expiry)
        const owner = untilIdle ? activePauses(this.store).filter((p) => p.owner) : [];
        if (owner.length && (owner.some((p) => p.reason === 'auth') || (!this.openRuns().length && !this.integrationJob))) {
          process.stderr.write('[supervisor] paused for the owner (sign-in problem); fix it, then run: supervisor.mjs unpause\n');
          this.exitCode = 4;
          break;
        }
        await sleep(tickMs);
      }
      // Never leave an integration half-done on a clean exit; after losing the lock, leave it to the new holder.
      if (this.integrationJob && !this.lost) await this.integrationJob;
    } finally {
      clearInterval(hb);
      await this.flushCleanups();
      this.scanner?.close();
    }
    return this.exitCode ?? 0;
  }

  heartbeat() {
    if (!this.token || this.lost) return;
    try {
      if (!this.store.run('UPDATE supervisor SET heartbeat_at = ? WHERE id = 1 AND token = ?', now(), this.token)) this.lost = true;
    } catch { /* busy or closed: the next beat or tick tries again */ }
  }

  /** True while the supervisor row still carries this engine's token (acquireLock of a takeover replaces it). */
  ownsLock() {
    if (!this.token) return true;
    if (!this.lost && this.store.supervisorRow()?.token !== this.token) this.lost = true;
    return !this.lost;
  }

  loseLock() {
    this.lost = true;
    this.exitCode = 3;
    this.noteOnce('lock_lost', 'error', 'lock_lost', { pid: process.pid, holder: this.store.supervisorRow()?.pid ?? null });
    process.stderr.write('[supervisor] another supervisor took the lock: stopping without touching anything more\n');
  }

  /** Called before every git side effect of an integration. */
  assertOwner() {
    if (this.ownsLock()) return;
    this.loseLock();
    throw new LockLost();
  }

  async tick() {
    if (!this.ownsLock()) { this.loseLock(); return; }
    this.heartbeat();
    // The ownership scan comes first: it waits on the process table, and a stop --now that arrives meanwhile is
    // seen below, before anything is launched.
    await this.phase('procs', () => this.scanProcs());
    const sup = this.store.supervisorRow();
    if (sup.stop_requested === 2) {
      await this.interruptOpenRuns('stop --now');
      this.exitCode = 0;
      return;
    }
    const stopSeen = !this.stopRequested && sup.stop_requested === 1;
    this.stopRequested = sup.stop_requested === 1;
    // once per soft stop: from this tick on nothing new is imported or started (the test of the import waits for it)
    if (stopSeen) this.store.event('info', 'stop_seen', { open: this.openRuns().length });
    await this.phase('watch', () => this.watchRuns());
    await this.phase('queue', () => this.syncQueue());
    await this.phase('claims', () => this.keepClaims());
    await this.phase('prs', () => this.pollPrs());
    await this.phase('advance', () => this.advanceTasks());
    await this.phase('github', () => this.retryGithub());
    if (this.stopRequested) {
      if (!this.openRuns().length && !this.integrationJob) this.exitCode = 0;
      return;
    }
    await this.phase('cooldown', () => this.retryCooledDown());
    await this.phase('start', () => this.startWork());
    await this.phase('integrate', () => this.startIntegration());
    await this.phase('coordinate', () => this.scheduleCoordinator());
    await this.phase('launch', () => this.launchSteps());
  }

  /** One tick phase: an unexpected error is recorded (once per message) and the loop goes on. */
  async phase(name, fn) {
    try {
      await fn();
    } catch (err) {
      const msg = String(err?.message ?? err);
      this.noteOnce(`phase:${name}:${msg}`, 'error', 'tick_error', { phase: name, error: tail(String(err?.stack ?? err), 3000) });
      process.stderr.write(`[supervisor] ${name}: ${msg}\n`);
    }
  }

  openRuns() { return this.store.all('SELECT * FROM runs WHERE ended_at IS NULL'); }

  isIdle() {
    if (this.integrationJob || this.openRuns().length) return false;
    if (this.store.get("SELECT 1 FROM steps WHERE status IN ('queued', 'running')")) return false;
    return !this.hasRunnable();
  }

  /** Some task can still move without a person: runnable, or pending with every dependency integrated. */
  hasRunnable() {
    const all = this.store.tasks();
    // #311: a READY task whose every lane or file holder is SUBMITTED waits for a founder's merge (the PR poll then
    // moves the holder to INTEGRATED and the task starts); without this `--until-idle` never ends while one waits
    const waitsForMerge = (t) => {
      if (t.status !== 'READY') return false;
      const blockers = this.laneBlockers(t);
      return blockers.length > 0 && blockers.every((b) => b.status === 'SUBMITTED');
    };
    return all.some((t) => (RUNNABLE.includes(t.status) && !waitsForMerge(t))
      || (t.status === 'PENDING' && (t.deps ?? []).every((d) => this.depMet(d)))
      || (t.status === 'BLOCKED' && this.store.metaJson(`cooldown:${t.id}`)?.nextAt != null)) // retried after its cool-down
      || this.store.metaWithPrefix('netretry:gh:').length > 0; // a PR call waits for its retry
  }

  /** A pause that waits for the owner is in force: a sign-in failure, or the sign-in-expiry stop (lib/pause.mjs). */
  pausedForOwner() {
    return activePauses(this.store).some((p) => p.owner);
  }

  /**
   * Every result line's credential_expires_at goes into meta.credential (the latest reading). The expiry stop is
   * computed from it (credentialStops), so a later expiry lifts that stop and nothing else; `stopped` records that
   * the stop's `paused` event went out, so it is announced and lifted once.
   */
  noteCredential(result) {
    const ms = expiryMs(result?.credential_expires_at);
    if (ms == null) return;
    this.store.tx(() => {
      const prev = this.store.metaJson('credential');
      if (prev?.expiresAt === ms) return;
      const next = { expiresAt: ms, at: now(), ...(prev?.stopped && credentialStops({ expiresAt: ms }) ? { stopped: true } : {}) };
      this.store.setMeta('credential', next);
      this.store.event('info', 'credential_expiry', { expiresAt: iso(ms), previous: prev ? iso(prev.expiresAt) : null });
      if (prev?.stopped && !next.stopped) this.store.event('info', 'resumed', { reason: 'auth_expiring', expiresAt: iso(ms) });
    });
  }

  /** Before launching: under 24 h left, one owner escalation per expiry; under 1 h, the stop's events (credentialStops holds launches). */
  checkCredential() {
    this.store.tx(() => {
      const c = this.store.metaJson('credential');
      if (!c?.expiresAt) return;
      const left = c.expiresAt - now();
      const next = { ...c };
      if (left < CREDENTIAL_WARN_MS && c.warned !== c.expiresAt) {
        next.warned = c.expiresAt;
        this.store.event('owner', 'owner_escalation', { item: `The Claude sign-in expires at ${iso(c.expiresAt)}`,
          why: `${(left / 3_600_000).toFixed(1)} h left; sessions fail with a sign-in error after that, and under 1 h the supervisor starts no new session`,
          options: ['sign in to Claude Code again on this PC (claude /login)'],
          recommendation: 'sign in again before it expires; launches resume when a session reports the later expiry, or with supervisor.mjs unpause' });
      }
      const stops = credentialStops(c);
      if (stops && !c.stopped) {
        next.stopped = true;
        this.store.event('owner', 'paused', { reason: 'auth_expiring', until: null, expiresAt: iso(c.expiresAt),
          action: 'sign in to Claude Code again (claude /login); launches resume when a session reports a later expiry, or run: supervisor.mjs unpause' });
      } else if (!stops && c.stopped) {
        next.stopped = false; // unpause acknowledged this expiry
        this.store.event('info', 'resumed', { reason: 'auth_expiring', by: 'unpause' });
      }
      if (next.warned !== c.warned || next.stopped !== c.stopped) this.store.setMeta('credential', next);
    });
  }

  noteOnce(key, level, type, detail) {
    if (this.noted.has(key)) return;
    this.noted.add(key);
    this.store.event(level, type, detail);
  }

  /** After a start or a crash: adopt live runs, classify dead ones, requeue steps left running without a run. */
  reconcile() {
    this.store.event('info', 'supervisor_start', { pid: process.pid, script: SUPERVISOR_PATH });
    const bashDirs = gitBashDirs(process.env);
    if (bashDirs.length) this.store.event('info', 'git_bash_path', { prepended: bashDirs, for: 'sessions, integration checks and npm install' });
    this.killLeftoverCheck();
    for (const run of this.openRuns()) {
      const alive = run.pid ? pidAlive(run.pid) && isOurProcess(run) !== false : this.fileFresh(run);
      if (alive) {
        this.store.event('info', 'run_adopted', { step: run.step_id, run: run.id, pid: run.pid });
        this.initWatch(run, true);
      } else {
        this.finishRun(run, { stalled: false });
      }
    }
    for (const s of this.store.steps("status = 'running'")) {
      this.store.tx(() => {
        if (this.store.get('SELECT 1 FROM runs WHERE step_id = ? AND ended_at IS NULL', s.id)) return;
        if (cancelledFor(s, s.task_id ? this.store.task(s.task_id) : null)) { this.store.updateStep(s.id, { status: 'cancelled', ended_at: now() }); return; }
        this.store.updateStep(s.id, { status: 'queued', next_mode: s.session_id ? 'resume' : 'fresh', next_run_at: 0 });
        this.store.event('warn', 'step_requeued', { task: s.task_id, step: s.id });
      });
    }
    // Runs that ended while no supervisor cleaned their processes (a crash, a CLI that died part-way) are swept by the
    // first tick's scanProcs, with the reason 'found ended after a supervisor restart'.
  }

  /**
   * The scanner, made on first use; loop() starts its helper ahead of the first scan (warm). Each helper it starts is
   * named once in a process_scan_helper event.
   */
  procScanner() {
    return (this.scanner ??= new ProcessScanner({ onHelper: (h) => this.store.event('info', 'process_scan_helper', h) }));
  }

  /**
   * Records the processes of every open run in run_procs. One process-table read covers all of them, at most once
   * every processScanSeconds; on Windows the read is a query to the persistent helper (about 0.2-0.6 s), not a new
   * PowerShell. The helper is never recorded, and each record found alive is marked seen at the read's start. Then
   * it cleans the processes of runs that ended without a cleanup. Off when processCleanup is false.
   */
  async scanProcs() {
    if (!this.procsOn) return;
    await this.flushCleanups();
    if (now() - this.scannedAt < this.cfg.processScanSeconds * 1000) return;
    this.scannedAt = now();
    if (this.openRuns().some((r) => r.pid)) {
      const scanner = this.procScanner();
      const { table, error, via, at, helper } = await scanner.table();
      const exclude = new Set(helper ? [helper] : []);
      // the helper could not answer: this scan started a PowerShell of its own (slower, still complete)
      if (via === 'once') this.noteOnce(`procs-helper:${scanner.lastError}`, 'warn', 'process_scan_helper_failed', { error: scanner.lastError });
      if (error && !table.size) this.noteOnce(`procs:${error}`, 'warn', 'process_scan_failed', { error });
      else {
        for (const run of this.openRuns()) { // read again: a run may have ended during the scan
          if (!run.pid) continue;
          // asked after the read: a child that has not exited yet still held its pid when the table was read
          const child = this.children.get(run.id);
          recordOwnership(this.store, table, run, { childAlive: Boolean(child && !child.exited), at, exclude });
        }
      }
    }
    const reason = this.sweepReason;
    this.sweepReason = 'ended without a cleanup';
    try { await sweepAsync(this.store, reason, { scanner: this.procScanner() }); } catch (err) {
      this.store.event('error', 'process_cleanup', { reason, error: tail(String(err?.stack ?? err), 2000), processes: [] });
    }
  }

  /**
   * Cleanup of one ended (or ending) run's processes through the scanner; see cleanupRunProcs. The run is claimed now;
   * the table read and the kills finish in flushCleanups, which the tick awaits before it launches anything.
   * `after(cleaned)` runs once the cleanup is done; cleaned is the list, or null when cleanup is off or was done elsewhere.
   */
  cleanupProcs(run, reason, after = null) {
    const report = (err) => this.noteOnce(`cleanup:${run.id}:${err?.message ?? err}`, 'error', 'tick_error', { phase: 'cleanup', run: run.id, error: tail(String(err?.stack ?? err), 2000) });
    if (!this.procsOn) {
      try { after?.(null); } catch (err) { report(err); }
      return;
    }
    const child = this.children.get(run.id); // the held state object: it reads exited once the child has gone
    const childAlive = () => Boolean(child && !child.exited);
    this.cleanups.push(cleanupRunProcsAsync(this.store, run, reason, { scanner: this.procScanner(), childAlive })
      .then((cleaned) => { try { after?.(cleaned); } catch (err) { report(err); } }));
  }

  /** Waits for every run cleanup in flight (none of them rejects). */
  async flushCleanups() {
    while (this.cleanups.length) await Promise.all(this.cleanups.splice(0));
  }

  /** stop --now in the loop: markInterrupted, the cleanups through the scanner, then the session trees still running. */
  async interruptOpenRuns(reason) {
    for (const r of markInterrupted(this.store, reason)) {
      this.cleanupProcs(r, `interrupted (${reason})`, (cleaned) => { if (!sessionHandled(r, cleaned)) killRunTree(r); });
    }
    await this.flushCleanups();
  }

  /**
   * An integration check recorded by an earlier supervisor that died during it (meta.check_proc) may still run in the
   * task worktree (on POSIX it outlives its parent): its tree is killed before the submit runs the checks again.
   * The pid counts as the check only when the process started when the check was recorded (a freed pid is reused fast).
   */
  killLeftoverCheck() {
    const cp = this.store.metaJson('check_proc');
    if (!cp?.pid) return;
    if (pidAlive(cp.pid)) {
      const info = processInfo(cp.pid);
      const same = info.startMs != null ? info.startMs <= cp.at + 2000 && info.startMs >= cp.at - 60_000
        : Boolean(info.commandLine && cp.argv0 && info.commandLine.includes(path.basename(String(cp.argv0))));
      if (same) {
        killTree(cp.pid);
        this.store.event('warn', 'check_killed', { task: cp.task, check: cp.check, pid: cp.pid, why: 'left running by an earlier supervisor' });
      } else {
        this.store.event('info', 'check_not_killed', { task: cp.task, pid: cp.pid, why: 'the pid now belongs to another process (or cannot be told apart)' });
      }
    }
    this.store.setMeta('check_proc', null);
  }

  fileFresh(run) {
    try { return now() - statSync(run.out_file).mtimeMs < this.cfg.stallMinutes * 60_000; } catch { return false; }
  }

  // ---- watching runs ----------------------------------------------------------------------------------------------
  initWatch(run, adopted = false) {
    let size = 0;
    let mtime = run.started_at;
    try { const st = statSync(run.out_file); size = st.size; mtime = st.mtimeMs; } catch { /* not written yet */ }
    const w = { size, lastGrowth: adopted ? Math.max(mtime, run.started_at) : now(), offset: 0, rest: '' };
    this.watch.set(run.id, w);
    return w;
  }

  async watchRuns() {
    // A run that `task cancel` ended while its session (launched by this process) still runs: the CLI kills it after
    // its commit; if that kill did not happen, this one does. A child that has not exited still owns its pid.
    for (const [id, c] of this.children) {
      if (c.exited) continue;
      const r = this.store.get('SELECT * FROM runs WHERE id = ?', id);
      if (r?.ended_at && r.classification === 'cancelled') {
        this.cleanupProcs({ ...r, id, step_id: r.step_id }, 'cancelled (task cancel)', (cleaned) => {
          if (r.pid && !c.exited && !sessionHandled(r, cleaned)) killTree(r.pid);
        });
        this.children.delete(id);
        this.watch.delete(id);
      }
    }
    const stallMs = this.cfg.stallMinutes * 60_000;
    for (const run of this.openRuns()) {
      try { this.watchRun(run, stallMs); } catch (err) {
        this.noteOnce(`watch:${run.id}:${err.message}`, 'error', 'tick_error', { phase: 'watch', run: run.id, error: tail(String(err?.stack ?? err), 2000) });
      }
    }
    // the ended runs' cleanups finish before anything is launched (a resumed step's new processes are never in them)
    await this.flushCleanups();
  }

  watchRun(run, stallMs) {
    const w = this.watch.get(run.id) ?? this.initWatch(run, true);
    let size = w.size;
    try { size = statSync(run.out_file).size; } catch { /* keep the old size */ }
    if (size !== w.size) { w.size = size; w.lastGrowth = now(); this.scanNew(run, w); }
    const child = this.children.get(run.id);
    const alive = child?.exited ? false : run.pid ? pidAlive(run.pid) : now() - w.lastGrowth < stallMs;
    if (alive && now() - w.lastGrowth >= stallMs) {
      this.cleanupProcs(run, 'stalled', (cleaned) => {
        if (run.pid && !sessionHandled(run, cleaned) && !child?.exited && isOurProcess(run) !== false) killTree(run.pid);
      });
      this.store.event('warn', 'run_stalled', { step: run.step_id, run: run.id, pid: run.pid, quietMinutes: Math.round((now() - w.lastGrowth) / 60_000) });
      this.finishRun(run, { stalled: true });
    } else if (!alive) {
      this.finishRun(run, { stalled: false });
    }
  }

  /** Reads what a live run appended since the last tick, for rate_limit_event lines (usage tracking). */
  scanNew(run, w) {
    let fd;
    try { fd = openSync(run.out_file, 'r'); } catch { return; }
    try {
      const len = Math.min(w.size - w.offset, 8 * 1024 * 1024);
      if (len <= 0) return;
      const buf = Buffer.alloc(len);
      const n = readSync(fd, buf, 0, len, w.offset);
      w.offset += n;
      const lines = (w.rest + buf.toString('utf8', 0, n)).split('\n');
      w.rest = lines.pop() ?? '';
      if (w.rest.length > 1_000_000) w.rest = '';
      for (const line of lines) {
        if (!line.includes('"rate_limit_event"')) continue;
        const o = parseJson(line);
        if (o?.type === 'rate_limit_event') this.setUsage(usageFrom(o.rate_limit_info));
      }
    } finally {
      closeSync(fd);
    }
  }

  setUsage(u) {
    if (u) this.store.setMeta('usage', { ...u, at: now() });
  }

  finishRun(run, { stalled }) {
    const step = this.store.step(run.step_id);
    const task = step?.task_id ? this.store.task(step.task_id) : null;
    const parsed = parseRunFile(run.out_file);
    const output = extractOutput(parsed.result);
    const errors = output ? validate(loadSchema(step.role).schema, output) : ['no JSON output'];
    const raw = classify(parsed, { stalled, outputValid: errors.length === 0 });
    const handedOff = raw === 'succeeded' && contextHandoff(step.role, output);
    const cls = handedOff ? 'context' : raw;
    const sessionId = parsed.init?.session_id ?? null;
    this.setUsage(usageFrom(parsed.rateLimits.at(-1)));
    this.noteCredential(parsed.result);
    if (parsed.init?.model && step.model && !String(parsed.init.model).startsWith(step.model)) {
      this.store.event('warn', 'model_mismatch', { task: step.task_id, step: step.id, requested: step.model, actual: parsed.init.model });
    }
    // An agent file's permissionMode or a leaked MCP connector would change what the session may do: make it visible.
    if (parsed.init && parsed.init.permissionMode && parsed.init.permissionMode !== 'auto') {
      this.store.event('warn', 'permission_mode_mismatch', { task: step.task_id, step: step.id, requested: 'auto', actual: parsed.init.permissionMode });
    }
    if (parsed.init && Array.isArray(parsed.init.mcp_servers) && parsed.init.mcp_servers.length) {
      this.store.event('error', 'mcp_servers_present', { task: step.task_id, step: step.id, servers: parsed.init.mcp_servers.map((m) => m?.name ?? m) });
    }
    const decision = this.decide(step, task, run, cls, output, errors, parsed, sessionId);
    this.store.tx(() => {
      const changed = this.store.run('UPDATE runs SET ended_at = ?, exit_code = ?, classification = ?, cost_usd = ?, session_id = COALESCE(?, session_id) WHERE id = ? AND ended_at IS NULL',
        now(), this.children.get(run.id)?.code ?? null, cls, Number(parsed.result?.total_cost_usd) || null, sessionId, run.id);
      if (!changed) return; // ended elsewhere (stop --now, task cancel)
      if (sessionId) this.store.updateStep(step.id, { session_id: sessionId });
      // The decision was made from a snapshot: a task cancelled since then never gets a step requeued or advanced.
      const cur = this.store.step(step.id);
      if (cur?.status !== 'running' || cancelledFor(step, step.task_id ? this.store.task(step.task_id) : null)) {
        if (['queued', 'running'].includes(cur?.status)) this.store.updateStep(step.id, { status: 'cancelled', ended_at: now() });
        this.store.event('info', 'run_classified', { task: step.task_id, step: step.id, run: run.id, runNo: run.run_no, classification: cls,
          outcome: 'dropped: the task was cancelled' });
        return;
      }
      this.store.event(cls === 'succeeded' ? 'info' : 'warn', 'run_classified', { task: step.task_id, step: step.id, run: run.id, runNo: run.run_no,
        classification: cls, outcome: decision.kind, ...(errors.length && output ? { errors: errors.slice(0, 5) } : {}),
        ...(handedOff ? { blockedReason: handoffSaid(output) } : {}) });
      this.applyDecision(step, task, decision);
    });
    this.cleanupProcs(run, `ended: ${cls}`);
    this.watch.delete(run.id);
    this.children.delete(run.id);
  }

  /** What to do with a step after one of its runs ended: the recovery table. Read-only (git reads only). */
  decide(step, task, run, cls, output, errors, parsed, sessionId) {
    const history = [...this.store.all('SELECT classification c FROM runs WHERE step_id = ? AND id != ? AND classification IS NOT NULL ORDER BY id', step.id, run.id).map((r) => r.c), cls];
    const counted = history.filter((c) => !NOT_COUNTED.has(c)).length;
    // A resume that died before its init line (e.g. the conversation could not be found) is not resumed again.
    const resumable = sessionId ?? (run.mode === 'resume' ? null : step.session_id);
    const more = (d, said = '') => (counted >= this.cfg.maxRunsPerStep
      ? { kind: 'fail', reason: `run budget spent: ${counted} runs (${history.join(', ')})${said ? `; the last session said: ${said}` : ''}` } : d);
    const backoff = (i) => this.cfg.backoffSeconds[Math.min(Math.max(i, 0), this.cfg.backoffSeconds.length - 1)] * 1000;
    const again = (delay) => (resumable
      ? { kind: 'requeue', mode: 'resume', prompt: render('continue'), at: now() + delay }
      : { kind: 'requeue', mode: 'fresh', prompt: this.freshPrompt(step, task), at: now() + delay });
    const pauseBound = () => {
      const since = step.pause_since ?? now();
      return { since, over: now() - since > this.cfg.maxPauseHours * 3_600_000 };
    };
    switch (cls) {
      case 'succeeded': {
        if (step.role === 'builder' && output.status === 'done' && task) {
          const why = this.builderIncomplete(task, step);
          if (why) {
            if (step.commit_asked) return { kind: 'fail', reason: `builder reported done but ${why}` };
            return more({ kind: 'requeue', mode: 'resume', prompt: render('commit', { why }), at: now(), set: { commit_asked: 1 } });
          }
        }
        return { kind: 'succeed', output };
      }
      case 'bad_output':
        if (step.bad_output_asked) return { kind: 'fail', reason: `output missing or invalid twice: ${errors.slice(0, 5).join('; ')}` };
        return more({ kind: 'requeue', mode: resumable ? 'resume' : 'fresh', at: now(), set: { bad_output_asked: 1 },
          prompt: resumable ? render('bad-output', { errors: errors.slice(0, 5).join('; ') }) : this.freshPrompt(step, task) });
      case 'max_turns':
        return more(again(0));
      case 'budget':
        return { kind: 'fail', reason: `the session hit --max-budget-usd ${this.cfg.budgetUsd[step.role]} (${history.join(', ')})` };
      case 'auth':
        return { kind: 'pause', reason: 'auth', until: FOREVER, requeue: again(0) };
      case 'usage_limit': {
        // The pause lasts until the limit lifts, but never past maxPauseHours from this step's first pause: a limit
        // that lifts later blocks the task (environment) for the owner instead of stopping every launch for days.
        const since = step.pause_since ?? now();
        const bound = since + this.cfg.maxPauseHours * 3_600_000;
        const known = limitResetAt(parsed);
        const resetsAt = known ?? Math.floor(now() / 1000) + UNKNOWN_LIMIT_WAIT_SEC;
        const until = Math.max(resetsAt * 1000 + this.cfg.usageResumeGraceSec * 1000, now() + 1000);
        if (until > bound) {
          return { kind: 'fail', blockedKind: 'environment', bound: true, reason: `the usage limit lifts at ${iso(resetsAt * 1000)}${known ? '' : ' (time unknown)'}, ` +
            `beyond maxPauseHours (${this.cfg.maxPauseHours} h) from the first pause at ${iso(since)}` };
        }
        return { kind: 'pause', reason: 'usage_limit', until, resetsAt, resetKnown: Boolean(known), pauseSince: since, requeue: { ...again(0), at: until } };
      }
      case 'overloaded': {
        const b = pauseBound();
        if (b.over) return { kind: 'fail', blockedKind: 'environment', bound: true, reason: `overload pauses exceeded maxPauseHours (${this.cfg.maxPauseHours} h)` };
        const n = history.filter((c) => c === 'overloaded').length;
        return { ...again(backoff(n - 1)), pauseSince: b.since };
      }
      case 'context':
        return more({ kind: 'requeue', mode: 'fresh', prompt: this.freshPrompt(step, task, 'context'), at: now() },
          contextHandoff(step.role, output) ? handoffSaid(output) : '');
      case 'crashed':
      case 'stalled':
      default:
        return more(again(backoff(counted - 1)));
    }
  }

  builderIncomplete(task, step) {
    try { return this.builderCheck(task, step); } catch (err) { return `the worktree could not be checked: ${err.message}`; }
  }

  builderCheck(task, step) {
    const wt = task.worktree;
    const dirty = porcelain(wt);
    if (dirty) return `the worktree has uncommitted changes:\n${tail(dirty, 1500)}`;
    if (commitCount(wt, task.base_sha, 'HEAD') === 0) return `there are no commits on ${task.branch} since ${String(task.base_sha).slice(0, 10)}`;
    if (step.purpose === 'rework' && task.reviewed_sha && revParse(wt, 'HEAD') === task.reviewed_sha) {
      return `HEAD is still ${task.reviewed_sha.slice(0, 10)}, the commit the findings were about: there is no new commit`;
    }
    return null;
  }

  /** The prompt for a fresh run after the first: the recovery brief for a builder, the original prompt otherwise. */
  freshPrompt(step, task, why = 'crash') {
    if (step.role !== 'builder' || !task?.worktree) {
      return why === 'context' ? withNote(step.prompt, '(An earlier session for this step ran out of context: start over and keep reads short.)') : step.prompt;
    }
    const wt = task.worktree;
    const commits = git(wt, ['log', '--oneline', `${task.base_sha}..HEAD`, '--'], { allowFail: true }).stdout || '(none)';
    const dirty = git(wt, ['status', '--porcelain'], { allowFail: true }).stdout || '(none)';
    return render('recovery', { ...this.taskVars(task), commits: tail(commits, 3000), dirty: tail(dirty, 2000), findings: task.findings || '(none)', temp: this.stepTmp(step.id) });
  }

  applyDecision(step, task, d) {
    const s = this.store;
    if (d.kind === 'succeed') {
      s.updateStep(step.id, { status: 'succeeded', result: d.output, ended_at: now(), pause_since: null, error: null });
      if (step.role === 'coordinator') {
        for (const e of d.output.ownerEscalations ?? []) s.event('owner', 'owner_escalation', { task: step.task_id, step: step.id, ...e });
        s.event('info', 'coordinator_summary', { task: step.task_id, step: step.id, purpose: step.purpose, summary: tail(d.output.summary, 4000) });
      }
      return;
    }
    if (d.kind === 'fail') {
      s.updateStep(step.id, { status: 'failed', error: d.reason, ended_at: now() });
      s.event('error', 'step_failed', { task: step.task_id, step: step.id, role: step.role, reason: d.reason });
      if (d.bound) s.event('owner', 'pause_bound_exceeded', { task: step.task_id, step: step.id, reason: d.reason });
      if (task && step.role !== 'coordinator') {
        const kind = d.blockedKind ?? 'engineering';
        this.blockTask(task, kind === 'engineering' ? 'ENGINEERING_BLOCKED' : 'BLOCKED', kind, `${step.role} ${step.purpose} step failed: ${d.reason}`);
      }
      return;
    }
    const r = d.kind === 'pause' ? d.requeue : d;
    if (d.kind === 'pause') {
      // Each pause has its own record (lib/pause.mjs): a usage limit never replaces or shortens a sign-in failure's
      // pause, and a later usage limit only moves the end of the usage pause later.
      if (d.reason === 'auth') {
        s.run('UPDATE supervisor SET owner_pause = ? WHERE id = 1 AND owner_pause IS NULL',
          JSON.stringify({ reason: 'auth', at: now(), task: step.task_id ?? null, step: step.id }));
      } else {
        s.run('UPDATE supervisor SET paused_until = MAX(COALESCE(paused_until, 0), ?), pause_reason = ? WHERE id = 1', d.until, d.reason);
      }
      s.event(d.reason === 'auth' ? 'owner' : 'warn', 'paused', { task: step.task_id, step: step.id, reason: d.reason,
        until: d.until === FOREVER ? null : d.until, resetsAt: d.resetsAt ?? null, ...(d.resetKnown === false ? { resetKnown: false } : {}),
        ...(d.reason === 'auth' ? { action: 'sign in to Claude Code again, then run: supervisor.mjs unpause' } : {}) });
    }
    s.updateStep(step.id, { status: 'queued', next_mode: r.mode, next_prompt: r.prompt, next_run_at: r.at ?? 0,
      pause_since: d.pauseSince ?? null, ...(r.set ?? {}) });
  }

  // ---- task state machine -----------------------------------------------------------------------------------------
  /** Compare-and-set on the status, so a concurrent CLI change (cancel, unblock) is never overwritten. */
  setStatus(t, to, patch = {}) {
    return this.store.tx(() => {
      const cols = { ...patch, status: to };
      const names = Object.keys(cols);
      const vals = names.map((c) => (['deps', 'lanes', 'files', 'acceptance', 'verification', 'routing', 'waiting_on'].includes(c) && cols[c] != null ? JSON.stringify(cols[c]) : cols[c]));
      const ok = this.store.run(`UPDATE tasks SET ${names.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ? AND status = ?`, ...vals, now(), t.id, t.status);
      if (!ok) { this.store.event('warn', 'task_changed_elsewhere', { task: t.id, expected: t.status, wanted: to }); return false; }
      this.store.event(['BLOCKED', 'ENGINEERING_BLOCKED'].includes(to) ? 'warn' : 'info', 'task_status',
        { task: t.id, from: t.status, to, ...(patch.blocked_reason ? { reason: tail(patch.blocked_reason, 2000) } : {}) });
      Object.assign(t, patch, { status: to });
      return true;
    });
  }

  /**
   * `transient`: the block comes only from transient GitHub / network failures that outlasted their retries (issue #62).
   * Then, while cool-downs are left (transientCooldownMinutes, counted per task until it integrates or a person
   * unblocks it), the block needs no triage and retryCooledDown resumes the task when the cool-down is over; after the
   * last one it is an ordinary block that waits for a person. Any other block drops the task's cool-down record.
   */
  blockTask(t, status, kind, reason, patch = {}, { transient = false } = {}) {
    return this.store.tx(() => {
      const from = t.status;
      const key = `cooldown:${t.id}`;
      const waits = this.cfg.transientCooldownMinutes ?? [];
      const done = transient ? (this.store.metaJson(key)?.count ?? 0) : 0;
      const cool = transient && done < waits.length ? { count: done + 1, of: waits.length, inMin: waits[done] } : null;
      let text = reason;
      if (cool) text = `${reason}\nOnly transient GitHub/network failures: the supervisor retries the task by itself in ${cool.inMin} min (cool-down ${cool.count} of ${cool.of}).`;
      else if (transient) text = `${reason}\nOnly transient GitHub/network failures, still failing after ${done} automatic cool-down(s): check GitHub's status and the network, then task unblock it.`;
      if (!this.setStatus(t, status, { ...patch, blocked_kind: kind, blocked_reason: tail(text, 8000), blocked_from: from, triage_needed: cool ? 0 : 1 })) return false;
      this.store.run("UPDATE steps SET status = 'cancelled', ended_at = ? WHERE task_id = ? AND status = 'queued' AND role != 'coordinator'", now(), t.id);
      if (cool) {
        const nextAt = now() + cool.inMin * 60_000;
        this.store.setMeta(key, { count: cool.count, nextAt });
        this.store.event('warn', 'transient_cooldown', { task: t.id, count: cool.count, of: cool.of, inMin: cool.inMin, retryAt: iso(nextAt) });
      } else if (transient) this.store.setMeta(key, { count: done, nextAt: null });
      else this.store.deleteMeta(key);
      return true;
    });
  }

  /**
   * After a cool-down (blockTask with transient): the task goes back the way `task unblock` sends it (READY with
   * resume_to; lib/tasks.mjs resumeTarget), as the supervisor, without the owner's harness approval an unblock gives.
   */
  retryCooledDown() {
    for (const { key, value } of this.store.metaWithPrefix('cooldown:')) {
      if (value?.nextAt == null || value.nextAt > now()) continue;
      const id = key.slice('cooldown:'.length);
      this.store.tx(() => {
        const t = this.store.task(id);
        if (!t || t.status !== 'BLOCKED') { this.store.deleteMeta(key); return; } // unblocked or cancelled meanwhile
        this.store.setMeta(key, { count: value.count, nextAt: null });
        const lastBuild = this.store.steps("task_id = ? AND role = 'builder' AND status NOT IN ('cancelled', 'superseded')", id).at(-1);
        const target = resumeTarget(t, lastBuild, Boolean(t.worktree && existsSync(t.worktree)));
        const status = target === 'PENDING' ? 'PENDING' : 'READY';
        const note = `automatic retry after transient failures (cool-down ${value.count} of ${(this.cfg.transientCooldownMinutes ?? []).length})`;
        const patch = target === 'REWORK_REQUIRED' ? { findings: `The task was BLOCKED (${t.blocked_kind}): ${tail(t.blocked_reason, 3000)}\n\n${note}` } : {};
        if (!this.store.updateTaskIf(id, 'BLOCKED', { ...patch, status, resume_to: status === 'READY' ? target : null, blocked_kind: null,
          blocked_reason: null, blocked_from: null, triage_needed: 0 })) return;
        this.store.event('info', 'task_status', { task: id, from: 'BLOCKED', to: status, ...(status === 'READY' ? { resumeTo: target } : {}), note, caller: 'supervisor' });
      });
    }
  }

  advanceTasks() {
    const all = this.store.tasks("status NOT IN ('INTEGRATED', 'CANCELLED')");
    for (const t of all) {
      if (t.status === 'PENDING') {
        const waiting = (t.deps ?? []).filter((d) => !this.depMet(d));
        if (!waiting.length) this.setStatus(t, 'READY', { waiting_on: null });
        else if (JSON.stringify(waiting) !== JSON.stringify(t.waiting_on ?? [])) this.store.updateTask(t.id, { waiting_on: waiting });
      } else if (t.status === 'BUILDING') {
        this.advanceBuilding(t);
      } else if (t.status === 'REVIEWING') {
        this.advanceReviewing(t);
      }
    }
  }

  /** All of a task's dependencies are met (depMet). */
  depsMet(t) { return (t.deps ?? []).every((d) => this.depMet(d)); }

  /**
   * One dependency: a task id is met when that task is INTEGRATED; "#N" when the task of issue N is INTEGRATED or (github
   * on) issue N is CLOSED on GitHub. Answers are cached for ciPollSeconds; a CLOSED one stays. A read error is not met.
   */
  depMet(d) {
    if (!isIssueDep(d)) return Boolean(this.store.get("SELECT 1 FROM tasks WHERE id = ? AND status = 'INTEGRATED'", d));
    const n = Number(String(d).slice(1));
    if (this.store.get("SELECT 1 FROM tasks WHERE issue = ? AND status = 'INTEGRATED'", n)) return true;
    this.issueStates ??= new Map();
    const c = this.issueStates.get(n);
    if (c && (c.state === 'CLOSED' || Date.now() - c.at < (this.cfg.ciPollSeconds ?? 60) * 1000)) return c.state === 'CLOSED';
    let state = 'UNKNOWN';
    try { state = readIssue(this.ghRun(), this.cfg.repo, n).state; } catch (err) {
      this.noteOnce(`dep_issue:${n}:${err?.message ?? err}`, 'warn', 'dep_issue_error', { issue: n, error: errorText(String(err?.message ?? err), 500) });
    }
    this.issueStates.set(n, { state, at: Date.now() });
    return state === 'CLOSED';
  }

  /**
   * The tick phase `queue`: imports the GitHub queue (lib/queue.mjs) at start and then at most every ciPollSeconds.
   * A failure is an event once per message; nothing is cancelled on a failed list.
   */
  syncQueue() {
    if (this.stopRequested) return; // a soft stop finishes what runs: nothing new comes in
    const last = Number(this.store.meta('queue_at') ?? 0);
    if (this.queueSynced && Date.now() - last < (this.cfg.ciPollSeconds ?? 60) * 1000) return;
    this.queueSynced = true;
    this.store.setMeta('queue_at', String(Date.now()));
    try {
      const r = importQueue(this.store, this.cfg, this.ghRun());
      if (r.imported.length || r.updated.length || r.requeued.length || r.cancelled.length) {
        this.store.event('info', 'queue_imported', { imported: r.imported, updated: r.updated, requeued: r.requeued, cancelled: r.cancelled.map((c) => c.task) });
      }
      this.recheckClaims();
    } catch (err) {
      this.noteOnce(`queue_error:${err?.message ?? err}`, 'warn', 'queue_error', { error: errorText(String(err?.message ?? err), 1000) });
    }
    this.releaseClaims(); // outside the try: also after a failed list, and a failed release is tried again next pass
  }

  /**
   * Every CANCELLED or INTEGRATED task still holding an issue claim (cancelled by the queue, by task cancel or by its
   * closed PR, merged by a founder, when the release failed then, or before #311 released claims) has it released
   * (releaseTaskClaim). A gh error: one release_error per message; the next queue pass tries again.
   */
  releaseClaims() {
    for (const t of this.store.tasks("status IN ('CANCELLED', 'INTEGRATED') AND claim_comment_id IS NOT NULL AND issue IS NOT NULL")) {
      this.releaseClaimOf(t, t.status === 'INTEGRATED' ? 'merged' : 'cancelled', t.status);
    }
  }

  /** releaseTaskClaim for a task in `status`; a gh error is one release_error per message (releaseClaims retries it). */
  releaseClaimOf(t, reason, status) {
    const r = releaseTaskClaim(this.store, this.cfg, this.ghRun(), t.id, { reason, status });
    if (r && !r.ok) this.noteOnce(`release_error:${t.id}:${r.error}`, 'warn', 'release_error', { task: t.id, issue: t.issue, error: r.error });
  }

  /**
   * The tick phase `prs` (#311): every SUBMITTED task's PR is read at most once per ciPollSeconds (a fresh process reads
   * at once). Merged: INTEGRATED (onPrMerged). Closed: CANCELLED (onPrClosed). Required checks failed on the submitted
   * head: back to rework (onChecksFailed). Pending or passed: nothing (a founder merges). A read error is one
   * pr_poll_error per message; the task stays SUBMITTED and is read again after the interval. Each task on its own, so
   * one bad PR does not stop the others.
   */
  pollPrs() {
    const everyMs = (this.cfg.ciPollSeconds ?? 60) * 1000;
    this.prPollAt ??= new Map();
    for (const listed of this.store.tasks("status = 'SUBMITTED' AND pr IS NOT NULL")) {
      const at = this.prPollAt.get(listed.id);
      if (at != null && Date.now() - at < everyMs) continue;
      this.prPollAt.set(listed.id, Date.now());
      try {
        this.pollPr(listed.id);
      } catch (err) {
        const msg = errorText(String(err?.message ?? err), 1000);
        this.noteOnce(`pr_poll_error:${listed.id}:${msg}`, 'warn', 'pr_poll_error', { task: listed.id, pr: listed.pr, error: msg });
      }
    }
  }

  pollPr(id) {
    const t0 = this.store.task(id);
    if (!t0 || t0.status !== 'SUBMITTED' || t0.pr == null) return;
    const v = this.ghRun()(['pr', 'view', String(t0.pr), '--json', 'state,isDraft,mergedAt,mergeCommit,headRefOid,mergeable,statusCheckRollup',
      ...repoArgs(this.cfg)]);
    if (v.code !== 0) throw new GhError('pr view', v);
    const view = parseJson(v.out, null);
    if (!view || typeof view !== 'object') throw new Error(`gh pr view ${t0.pr}: unreadable answer`);
    const t = this.store.task(id); // read again: the row may have moved while gh ran
    if (!t || t.status !== 'SUBMITTED') return;
    const state = String(view.state ?? '').toUpperCase();
    if (state === 'MERGED' || view.mergedAt) return this.onPrMerged(t, view);
    if (state === 'CLOSED') return this.onPrClosed(t);
    // A null headRefOid counts as ours; a moved head is followed or blocked, and nothing else is judged this round.
    if (view.headRefOid && view.headRefOid !== t.submitted_sha) return this.onPrHeadMoved(t, String(view.headRefOid));
    const verdict = checksVerdict(view.statusCheckRollup ?? []);
    if (verdict.state === 'fail') return this.onChecksFailed(t, verdict.failed);
    if (view.mergeable === 'CONFLICTING') this.onPrConflicting(t);
  }

  /**
   * The PR head is not the submitted sha (#311): a founder pushed to task/<id>, or used GitHub's "Update branch". A
   * fast-forward of the submitted head in a clean worktree: the worktree follows it, submitted_sha becomes the new head
   * (pr_head_moved) and the next read judges its checks. Rewritten history, a dirty or missing worktree: ENGINEERING_BLOCKED
   * for a founder. A failed fetch (or the new head still missing after it) throws, so pollPrs notes pr_poll_error and the
   * task stays SUBMITTED until the next read (B3c-S4b). Nothing is ever pushed here.
   */
  onPrHeadMoved(t, to) {
    if (!/^[0-9a-f]{40,64}$/i.test(to)) throw new Error(`gh pr view ${t.pr}: unreadable headRefOid "${errorText(to, 80)}"`);
    const remote = this.cfg.remote;
    const from = t.submitted_sha;
    const branch = t.branch ?? `task/${t.id}`;
    const ref = taskPushRef(branch);
    const wt = t.worktree;
    const moved = `the PR branch ${branch} moved on GitHub (${String(from ?? '(none)').slice(0, 10)} -> ${to.slice(0, 10)})`;
    const block = (why) => this.blockTask(t, 'ENGINEERING_BLOCKED', 'engineering', `${why}; nothing was pushed. A founder decides which history to keep.`);
    if (!wt || !existsSync(wt)) return block(`${moved}, but its worktree ${wt ?? '(none)'} is missing`);
    const dirty = porcelain(wt);
    if (dirty) return block(`${moved}, but the worktree ${wt} has uncommitted changes:\n${tail(dirty, 1500)}`);
    const f = git(wt, ['fetch', '--no-tags', remote, `+${ref}:refs/remotes/${remote}/${ref.slice('refs/heads/'.length)}`], { allowFail: true, timeoutMs: 300_000 });
    if (f.code !== 0 || !revParse(wt, to)) {
      throw new Error(`${moved}, but fetching it failed: ${errorText(f.stderr || f.stdout || `${to} was not fetched`, 500)}`);
    }
    if (!from || !isAncestor(wt, from, to)) return block(`${moved.replace(' moved on GitHub', ' was rewritten on GitHub')}`);
    this.assertOwner();
    const m = git(wt, ['merge', '--ff-only', to], { allowFail: true });
    if (m.code !== 0) return block(`${moved}, but git merge --ff-only in ${wt} failed: ${errorText(m.stderr || m.stdout || `exit ${m.code}`, 500)}`);
    if (!this.store.updateTaskIf(t.id, 'SUBMITTED', { submitted_sha: to })) {
      this.store.event('warn', 'task_changed_elsewhere', { task: t.id, expected: 'SUBMITTED', wanted: 'SUBMITTED' });
      return;
    }
    t.submitted_sha = to;
    this.store.event('info', 'pr_head_moved', { task: t.id, pr: t.pr, from, to });
  }

  /**
   * GitHub reports the PR CONFLICTING with its base (#311). <remote>/<base> past the submitted head: pr_conflicting and
   * back to ACCEPTED, so the integrate phase submits it again (the submit merges the base: base_merged, or the
   * base-conflict rework). The base already in the head (GitHub has not recomputed yet): one pr_conflicting_stale per
   * head, kept in meta so a restart does not repeat it, and wait. A freshBaseTip error goes up to pollPrs (pr_poll_error).
   */
  onPrConflicting(t) {
    const baseRef = `${this.cfg.remote}/${this.cfg.base}`;
    const baseSha = this.freshBaseTip(t);
    if (isAncestor(this.cfg.repoRoot, baseSha, t.submitted_sha)) {
      const key = `pr_conflicting_stale:${t.id}`;
      if (this.store.metaJson(key)?.sha === t.submitted_sha) return;
      this.store.setMeta(key, { sha: t.submitted_sha, base: baseSha });
      this.store.event('info', 'pr_conflicting_stale', { task: t.id, pr: t.pr, base: baseRef, sha: baseSha });
      return;
    }
    if (this.setStatus(t, 'ACCEPTED')) this.store.event('info', 'pr_conflicting', { task: t.id, pr: t.pr, base: baseRef, sha: baseSha });
  }

  /** The PR was merged: INTEGRATED at its merge commit, the claim released, a clean worktree removed (the branch stays). */
  onPrMerged(t, view) {
    const sha = view.mergeCommit?.oid ?? null;
    if (!this.setStatus(t, 'INTEGRATED', { integrated_sha: sha })) return;
    this.store.event('info', 'pr_merged', { task: t.id, pr: t.pr, sha });
    this.store.deleteMeta(`pr_conflicting_stale:${t.id}`);
    this.releaseClaimOf(t, 'merged', 'INTEGRATED');
    const wt = t.worktree;
    if (!wt || !existsSync(wt)) return;
    let reason = null;
    try {
      if (porcelain(wt)) reason = 'uncommitted changes';
      else {
        const r = git(this.cfg.repoRoot, ['worktree', 'remove', wt], { allowFail: true });
        if (r.code !== 0) reason = `git worktree remove failed: ${errorText(r.stderr || r.stdout || `exit ${r.code}`, 500)}`;
      }
    } catch (err) {
      reason = errorText(String(err?.message ?? err), 500);
    }
    if (reason) this.store.event('warn', 'worktree_kept', { task: t.id, path: wt, reason });
    else this.store.event('info', 'worktree_removed', { task: t.id, path: wt });
  }

  /**
   * The PR was closed without a merge: CANCELLED, the claim released, and the queue label taken off the issue so the
   * queue does not import it again. The worktree and the branch are kept.
   */
  onPrClosed(t) {
    if (!this.setStatus(t, 'CANCELLED')) return;
    this.store.event('info', 'pr_closed', { task: t.id, pr: t.pr });
    this.store.deleteMeta(`pr_conflicting_stale:${t.id}`);
    this.releaseClaimOf(t, 'pr_closed', 'CANCELLED');
    if (t.issue == null) return;
    const label = this.cfg.queueLabel ?? 'runner';
    let r;
    try { r = this.ghRun()(['issue', 'edit', String(t.issue), ...repoArgs(this.cfg), '--remove-label', label]); } catch (err) { r = { code: -1, err: String(err?.message ?? err) }; }
    if (r.code !== 0) this.notePrError(t, 'issue edit', r);
  }

  /**
   * The required checks failed on the submitted head: ci_failed, the PR back to draft with status:in-progress (best
   * effort), and a rework round with the failed checks as its findings. The submit after the rework marks it ready again.
   */
  onChecksFailed(t, failed) {
    const pr = String(t.pr);
    const repo = repoArgs(this.cfg);
    this.store.event('warn', 'ci_failed', { task: t.id, pr: t.pr, sha: t.submitted_sha, checks: failed });
    for (const [what, args] of [['pr ready', ['pr', 'ready', pr, ...repo, '--undo']],
      ['pr edit', ['pr', 'edit', pr, ...repo, '--add-label', 'status:in-progress', '--remove-label', 'status:needs-review']]]) {
      let r;
      try { r = this.ghRun()(args); } catch (err) { r = { code: -1, err: String(err?.message ?? err) }; }
      if (r.code !== 0) this.notePrError(t, what, r);
    }
    const findings = render('pr-checks-failed', { pr, url: t.pr_url ?? '', sha: t.submitted_sha ?? '', checks: failed.join(', ') });
    this.reject(t, findings, 'failed CI on its PR');
  }

  notePrError(t, op, r) {
    const msg = errorText(String(r?.err || r?.out || `exit ${r?.code}`), 1000);
    this.noteOnce(`pr_error:${t.id}:${op}:${msg}`, 'warn', 'pr_error', { task: t.id, pr: t.pr, op, error: msg });
  }

  latestStep(t, role, sha = undefined) {
    const row = sha === undefined
      ? this.store.get("SELECT id FROM steps WHERE task_id = ? AND role = ? AND status NOT IN ('cancelled', 'superseded') ORDER BY id DESC LIMIT 1", t.id, role)
      : this.store.get("SELECT id FROM steps WHERE task_id = ? AND role = ? AND sha = ? AND status NOT IN ('cancelled', 'superseded') ORDER BY id DESC LIMIT 1", t.id, role, sha);
    return row ? this.store.step(row.id) : null;
  }

  /** True while the task still has the status this tick read (a CLI cancel, unblock or update may have changed it). */
  isCurrent(t) {
    return Boolean(this.store.get('SELECT 1 FROM tasks WHERE id = ? AND status = ?', t.id, t.status));
  }

  advanceBuilding(t) {
    const step = this.latestStep(t, 'builder');
    if (!step) { this.store.tx(() => { if (this.isCurrent(t)) this.createBuilderStep(t); }); return; }
    if (step.status === 'queued' || step.status === 'running') return;
    if (step.status === 'failed') { this.blockTask(t, 'ENGINEERING_BLOCKED', 'engineering', step.error ?? 'builder step failed'); return; }
    const out = step.result ?? {};
    if (out.status === 'blocked') {
      const kind = out.blockedKind ?? 'engineering';
      this.blockTask(t, kind === 'engineering' ? 'ENGINEERING_BLOCKED' : 'BLOCKED', kind, out.blockedReason || out.summary || 'the builder reported blocked');
      return;
    }
    this.releaseOurLock(t.worktree);
    const head = revParse(t.worktree, 'HEAD');
    if (!this.isCurrent(t)) return; // cancelled meanwhile: no push for it
    if (this.harnessGate(t, head)) return;
    if (!this.pushTask(t, head)) return;
    this.setStatus(t, 'REVIEWING', { reviewed_sha: head, build_log_entry: out.buildLogEntry || t.build_log_entry, findings: null });
  }

  /**
   * Blocks a task (owner) before its push when its own changes touch harness files and it is not kind "devflow": a
   * branch could otherwise change the agents, hooks or CI that review and test it. Its own changes: against where the
   * head meets the base branch (#311; main's own commits, also those merged in, are not the task's), else against the
   * task's base_sha when there is no base tip or no merge-base. Released by `task unblock`, which accepts exactly that
   * set of files and contents (harness_ok_fp); a later different change to them blocks again. Returns true when it blocked.
   */
  harnessGate(t, head) {
    if (t.kind === 'devflow') return false;
    const tip = this.baseTip();
    const against = (tip && git(t.worktree, ['merge-base', head, tip], { allowFail: true }).stdout) || t.base_sha;
    const d = changedPaths(t.worktree, against, head); // both sides of a rename, names verbatim
    const files = d.files ? d.files.filter(isHarnessPath) : null;
    if (files && !files.length) return false;
    const blobs = files ? git(t.worktree, ['ls-tree', '-r', head, '--', ...files.slice(0, 200)], { allowFail: true }).stdout : '';
    const fp = files ? sha256(`${files.join('\n')}\n${blobs}`) : null;
    if (fp && fp === t.harness_ok_fp) return false;
    const list = files ? `${files.slice(0, 20).join(', ')}${files.length > 20 ? ` and ${files.length - 20} more` : ''}`
      : `(the diff against ${short(against)} could not be read: ${tail(d.error, 300)})`;
    this.blockTask(t, 'BLOCKED', 'owner', `touches harness files; owner review required: ${list}. task/${t.id} at ${short(head)} was not ` +
      'pushed or reviewed. Review the change, then task unblock it (the same files with the same content are not blocked again), ' +
      'or, as the operator, give the task kind "devflow".', { harness_fp: fp });
    return true;
  }

  advanceReviewing(t) {
    const sha = t.reviewed_sha;
    const r = this.latestStep(t, 'reviewer', sha);
    const q = this.latestStep(t, 'qa', sha);
    if (!r || !q) {
      const cwd = this.harnessDir(); // the pinned harness; the task worktree is added with --add-dir
      this.store.tx(() => {
        if (!this.isCurrent(t)) return;
        const vars = { ...this.taskVars(t), sha };
        if (!r) this.createStep(t, 'reviewer', 'review', { sha, cwd, prompt: (step) => render('review', { ...vars, temp: this.stepTmp(step) }) });
        if (!q) this.createStep(t, 'qa', 'qa', { sha, cwd, prompt: (step) => render('qa', { ...vars, temp: this.stepTmp(step) }) });
      });
      return;
    }
    if (r.status === 'failed' || q.status === 'failed') {
      this.blockTask(t, 'ENGINEERING_BLOCKED', 'engineering', (r.status === 'failed' ? r.error : q.error) ?? 'review step failed');
      return;
    }
    if (r.status !== 'succeeded' || q.status !== 'succeeded') return;
    this.decideReview(t, r.result, q.result);
  }

  decideReview(t, rv, qv) {
    const head = revParse(t.worktree, 'HEAD');
    if (head !== t.reviewed_sha) {
      this.noteOnce(`review_stale:${t.id}:${t.reviewed_sha}:${head}`, 'warn', 'review_stale', { task: t.id, reviewed: t.reviewed_sha, head });
      if (!this.isCurrent(t) || this.harnessGate(t, head) || !this.pushTask(t, head)) return;
      this.store.updateTask(t.id, { reviewed_sha: head }); // new reviewer and qa steps next tick
      return;
    }
    let verdict = rv.verdict;
    let findings = rv.findings ?? [];
    if ((this.cfg.drillFaults?.rejectReview?.[t.id] ?? []).includes(t.attempt) && verdict === 'APPROVE') {
      verdict = 'CHANGES_REQUESTED';
      findings = [{ severity: 'blocking', file: '(drill)', problem: 'Drill fault: this review is rejected on purpose; add a one-line comment to the changed file and commit', failureScenario: 'the live drill checks the rework path' }];
      this.store.event('warn', 'drill_fault', { task: t.id, fault: 'rejectReview', attempt: t.attempt });
    }
    const text = this.formatVerdicts(verdict, findings, rv, qv);
    this.commentPr(t, t.reviewed_sha, text);
    const ownerish = (v) => v.verdict === 'BLOCKED' && ['owner', 'environment'].includes(v.blockedKind);
    if (ownerish(rv) || ownerish(qv)) {
      const v = ownerish(rv) ? rv : qv;
      this.blockTask(t, 'BLOCKED', v.blockedKind, v.blockedReason || text);
    } else if (verdict === 'APPROVE' && qv.verdict === 'PASS') {
      this.setStatus(t, 'ACCEPTED', { accepted_sha: t.reviewed_sha });
    } else {
      this.reject(t, text, 'rejected in review');
    }
  }

  formatVerdicts(verdict, findings, rv, qv) {
    const lines = [`Reviewer: ${verdict}`];
    for (const f of findings) lines.push(`- [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ''}: ${f.problem} (failure scenario: ${f.failureScenario})`);
    if (rv.blockedReason) lines.push(`  blocked: ${rv.blockedReason}`);
    lines.push(`QA: ${qv.verdict}`);
    for (const c of qv.commands ?? []) if (c.exitCode !== 0) lines.push(`- \`${c.command}\` exit ${c.exitCode}: ${c.summary}`);
    for (const f of qv.failures ?? []) lines.push(`- ${f}`);
    if (qv.blockedReason) lines.push(`  blocked: ${qv.blockedReason}`);
    if (qv.notes) lines.push(`QA notes: ${qv.notes}`);
    return tail(lines.join('\n'), 8000);
  }

  reject(t, findings, what) {
    const attempt = t.attempt + 1;
    if (attempt >= t.max_attempts) {
      return this.blockTask(t, 'ENGINEERING_BLOCKED', 'engineering', `${what} ${attempt} times (max_attempts ${t.max_attempts}). Last findings:\n${findings}`, { attempt });
    }
    return this.setStatus(t, 'REWORK_REQUIRED', { attempt, findings });
  }

  // ---- starting work ----------------------------------------------------------------------------------------------
  taskVars(t) {
    return { task: taskBlock(t), worktree: t.worktree, branch: t.branch ?? `task/${t.id}`, base: t.base_sha, baseBranch: this.cfg.base };
  }

  stepTmp(stepId) { return path.join(this.tempRoot, `step-${stepId}`); }

  route(role, t, purpose) {
    const r = { ...this.cfg.routing[role], ...(t?.routing?.[role] ?? {}) };
    if (role === 'builder' && purpose === 'rework' && t) {
      const reworks = this.store.get("SELECT COUNT(*) n FROM steps WHERE task_id = ? AND role = 'builder' AND purpose = 'rework'", t.id).n;
      r.effort = raiseEffort(r.effort, reworks + 1);
    }
    if (role === 'qa' && t && !t.routing?.qa) {
      const fails = this.store.steps("task_id = ? AND role = 'qa' AND status = 'succeeded'", t.id).filter((s) => s.result?.verdict === 'FAIL').length;
      if (fails >= 2) Object.assign(r, this.cfg.routing.qaEscalated);
    }
    return r;
  }

  /** Inserts a queued step; `prompt` may be a function of the new step id (for its private temp folder). */
  createStep(t, role, purpose, { sha = null, cwd, prompt }) {
    const r = this.route(role, t, purpose);
    const id = Number(this.store.prep(`INSERT INTO steps(task_id, role, purpose, attempt, status, model, effort, sha, cwd, prompt, created_at)
      VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, '', ?)`).run(t?.id ?? null, role, purpose, t?.attempt ?? 0, r.model, r.effort, sha, cwd, now()).lastInsertRowid);
    this.store.updateStep(id, { prompt: typeof prompt === 'function' ? prompt(id) : prompt });
    this.store.event('info', 'step_created', { task: t?.id ?? null, step: id, role, purpose, model: r.model, effort: r.effort });
    return id;
  }

  createBuilderStep(t) {
    const purpose = t.findings ? 'rework' : 'build';
    return this.createStep(t, 'builder', purpose, { cwd: t.worktree,
      prompt: (id) => render(purpose, { ...this.taskVars(t), findings: t.findings, attempt: t.attempt, temp: this.stepTmp(id) }) });
  }

  /**
   * The tasks t must wait for: active ones (BUILDING..INTEGRATING) whose lanes intersect t's or whose files overlap t's.
   */
  laneBlockers(t) {
    return this.store.tasks(`status IN (${ACTIVE.map(() => '?').join(', ')})`, ...ACTIVE)
      .filter((o) => o.id !== t.id && conflicts(t, o));
  }

  laneBlocker(t) { return this.laneBlockers(t)[0] ?? null; }

  async startWork() {
    let writers = this.store.get("SELECT COUNT(*) n FROM tasks WHERE status = 'BUILDING'").n;
    // An ordinary rework kept its lanes the whole time (REWORK_REQUIRED is active): no lane check needed.
    for (const t of this.store.tasks("status = 'REWORK_REQUIRED'")) {
      if (writers >= this.cfg.maxWriters) return;
      let prep = {};
      if (!t.worktree || !existsSync(t.worktree)) {
        try { prep = await this.prepareWorktree(t); } catch (err) {
          this.blockTask(t, 'BLOCKED', 'environment', `could not prepare the worktree: ${err.message}`, {}, { transient: Boolean(err?.transient) });
          continue;
        }
      }
      this.store.tx(() => { if (this.setStatus(t, 'BUILDING', prep)) this.createBuilderStep(t); });
      writers++;
    }
    // READY is the only way into the active states, for a new task and for one back from a block alike (`task unblock`
    // sets READY and resume_to, since a blocked task released its lanes), so this lane and file check covers both.
    for (const t of this.store.tasks("status = 'READY'")) {
      // #311, D81: a task without an issue (only an old state dir still has one) is blocked before anything starts: no claim,
      // no worktree, no draft PR, no session. Unblocking it would only block it again, so the owner cancels and requeues it.
      if (t.issue == null) {
        this.blockTask(t, 'BLOCKED', 'owner', 'has no GitHub issue: every task is queued from a runner issue and goes to main ' +
          'through its own pull request (#311, D81). Nothing was started. Cancel this task and queue it again from an issue labelled runner.');
        continue;
      }
      const target = t.resume_to || 'BUILDING';
      const writes = target === 'BUILDING' || target === 'REWORK_REQUIRED';
      if (writes && writers >= this.cfg.maxWriters) continue;
      const blocker = this.laneBlocker(t);
      if (blocker) { this.noteOnce(`lane:${t.id}:${blocker.id}:${t.updated_at}`, 'info', 'lane_wait', { task: t.id, behind: blocker.id }); continue; }
      // #311: an issue-driven task holds its issue's claim before it gets a worktree (claimForStart)
      if (!t.claim_comment_id && !this.claimForStart(t)) continue;
      const resumed = Boolean(t.resume_to);
      let prep = {};
      if (!resumed || !t.worktree || !existsSync(t.worktree)) {
        try { prep = await this.prepareWorktree(t); } catch (err) {
          this.blockTask(t, 'BLOCKED', 'environment', `could not prepare the worktree: ${err.message}`, {}, { transient: Boolean(err?.transient) });
          continue;
        }
      }
      // #311: its draft PR into <base> follows the worktree; until it exists the task stays READY and tries again
      if (!this.ensureDraftPr(t, { ...prep, worktree: prep.worktree ?? t.worktree })) continue;
      const to = target === 'REWORK_REQUIRED' ? 'BUILDING' : target;
      const started = this.store.tx(() => {
        if (this.laneBlocker(t)) return false; // checked again inside the transaction that takes the lanes
        if (!this.setStatus(t, to, { ...prep, resume_to: null })) return false;
        // a resumed BUILDING task already has its finished builder step (the push is what failed)
        if (to === 'BUILDING' && (!resumed || target === 'REWORK_REQUIRED')) this.createBuilderStep(t);
        return true;
      });
      if (started && writes) writers++;
    }
  }

  // ---- the claim protocol at READY (#311, CONTRIBUTING.md "The claim protocol") ------------------------------------
  /** The signed-in GitHub login (gh api user), read once per process. */
  ghLogin() {
    if (this.login) return this.login;
    const r = this.ghRun()(['api', 'user', '--jq', '.login']);
    if (r.code !== 0 || !r.out.trim()) throw new GhError('api user', r);
    return (this.login = r.out.trim());
  }

  /** A live claim the runner may take over: a task runner's (never an interactive one) idle for claimStaleHours. */
  staleSupervisorClaim(c) {
    return Boolean(c && c.kind === 'supervisor' && claimIdleMs(c) > (this.cfg.claimStaleHours ?? 72) * 3_600_000);
  }

  /**
   * Claims the issue of a READY task before it gets a worktree. First the overlap check against the open PRs: a blocking
   * line keeps it READY with waiting_on (event overlap_hold when the text changes), and each shared interface it shares
   * with a PR gets one comment on that PR (ledger overlap:<task>:<pr>). A live claim of someone else (an interactive
   * session's, or a task runner's that is not stale) makes it CLAIMED_ELSEWHERE without posting anything; a stale task
   * runner's claim is superseded. claimIssue posts the claim; won: the claim columns are stored (event claimed); lost:
   * CLAIMED_ELSEWHERE (event claim_lost_race), no worktree, PR or assignment. A gh error keeps it READY (event claim_error
   * once per message). Held or failed tasks are tried again at most every ciPollSeconds. True when the task holds the claim.
   */
  claimForStart(t) {
    this.claimTryAt ??= new Map();
    if ((this.claimTryAt.get(t.id) ?? 0) > Date.now()) return false;
    const later = () => { this.claimTryAt.set(t.id, Date.now() + (this.cfg.ciPollSeconds ?? 60) * 1000); return false; };
    const gh = this.ghRun();
    const repo = this.cfg.repo;
    try {
      const files = t.files ?? [];
      const migrations = files.filter((f) => /(?:^|\/)migrations\/\d{3,}_[^/*?]+$/.test(f)).map((f) => f.split('/').pop());
      const mine = { issue: t.issue, files: [], scope: parseScope(renderScope({ paths: files, migrations })) };
      // the task's own draft PR (this runner opened it, or a requeue kept it) never holds the task itself
      const own = (p) => (t.pr != null && p.number === t.pr) || p.branch === `task/${t.id}`;
      const report = overlapReport(mine, openPRs(gh, repo).filter((p) => !own(p)));
      for (const w of report.warnings) {
        const m = /^both touch the shared interface (.+?): coordinate with #(\d+)\b/.exec(w);
        if (!m || this.store.ledgerGet(`overlap:${t.id}:${m[2]}`)) continue;
        postComment(gh, repo, Number(m[2]), `The task runner is starting #${t.issue} (task ${t.id}), which also touches the shared interface ${m[1]}. ` +
          `Its scope: ${files.join(', ') || 'none'}. Coordinate the interface on this PR if either side has to adapt.`);
        this.store.ledgerSet(`overlap:${t.id}:${m[2]}`, { interface: m[1], at: now() });
      }
      if (report.blocking.length) {
        if (JSON.stringify(report.blocking) !== JSON.stringify(t.waiting_on ?? [])) {
          this.store.updateTask(t.id, { waiting_on: report.blocking });
          t.waiting_on = report.blocking;
          this.store.event('info', 'overlap_hold', { task: t.id, issue: t.issue, blocking: report.blocking });
        }
        return later();
      }
      if (t.waiting_on?.length) { this.store.updateTask(t.id, { waiting_on: null }); t.waiting_on = null; }
      const login = this.ghLogin();
      const nonce = t.claim_nonce || randomUUID();
      const won = (claim, supersedes = null) => {
        const cols = { claim_comment_id: claim.id, claim_nonce: nonce, claim_login: login, claim_beat_at: now() };
        if (!this.store.updateTaskIf(t.id, 'READY', cols)) return false;
        Object.assign(t, cols);
        // the latest claim of ours replaces the one before it: after a second requeue that one is ours to supersede too
        this.store.ledgerPut(`claim:${t.id}`, { comment: claim.id, nonce, issue: t.issue });
        this.store.event('info', 'claimed', { task: t.id, issue: t.issue, comment: claim.id, supersedes });
        return true;
      };
      const elsewhere = (winner, type) => {
        this.setStatus(t, 'CLAIMED_ELSEWHERE', { blocked_reason: `issue #${t.issue} is claimed by ${describeClaim(winner)}`, waiting_on: null });
        this.store.event('info', type, { task: t.id, issue: t.issue, winner: describeClaim(winner) });
        return false;
      };
      const before = claimState(issueComments(gh, repo, t.issue)).winner;
      // our own claim from a run that stopped before it was stored (the nonce is stored first)
      if (before && before.kind === 'supervisor' && t.claim_nonce && before.nonce === t.claim_nonce) return won(before);
      let supersedes = null;
      // our own earlier claim of this task, from before a requeue cleared the claim columns: superseded by the new one
      const ours = before && before.kind === 'supervisor' && this.store.ledgerGet(`claim:${t.id}`)?.comment === before.id;
      if (before && (ours || this.staleSupervisorClaim(before))) supersedes = before.id;
      else if (before) return elsewhere(before, 'claimed_elsewhere');
      if (!t.claim_nonce) { this.store.updateTask(t.id, { claim_nonce: nonce }); t.claim_nonce = nonce; }
      const sleepMs = (ms) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
      const res = claimIssue(gh, { slug: repo, issue: t.issue, login, host: os.hostname(), kind: 'supervisor', nonce, supersedes,
        settleMs: this.cfg.claimSettleMs ?? 3000, sleep: sleepMs, labels: [] });
      if (res.won) return won(res.claim, supersedes);
      if (!res.winner) throw new Error('the claim comment did not show up when the comments were read back (released again)');
      return elsewhere(res.winner, 'claim_lost_race');
    } catch (err) {
      const msg = errorText(String(err?.message ?? err), 1000);
      this.noteOnce(`claim_error:${t.id}:${msg}`, 'warn', 'claim_error', { task: t.id, issue: t.issue, error: msg });
      return later();
    }
  }

  /**
   * After a queue import: a CLAIMED_ELSEWHERE task whose issue has no live claim any more (released, superseded, or a
   * stale task runner's) goes back to READY (event claim_free). A read error leaves it as it is (event once per message).
   */
  recheckClaims() {
    for (const t of this.store.tasks("status = 'CLAIMED_ELSEWHERE' AND issue IS NOT NULL")) {
      try {
        const winner = claimState(issueComments(this.ghRun(), this.cfg.repo, t.issue)).winner;
        if (winner && !this.staleSupervisorClaim(winner)) continue;
        if (this.setStatus(t, 'READY', { blocked_reason: null, waiting_on: null })) {
          this.store.event('info', 'claim_free', { task: t.id, issue: t.issue, was: winner ? describeClaim(winner) : null });
        }
      } catch (err) {
        const msg = errorText(String(err?.message ?? err), 1000);
        this.noteOnce(`claim_recheck:${t.id}:${msg}`, 'warn', 'claim_error', { task: t.id, issue: t.issue, error: msg });
      }
    }
  }

  /**
   * The tick phase `claims`: a claimed issue task keeps its claim alive and yields when it is no longer its own. Once per
   * process (start-up, so after every restart) each claimed task is checked, except one that is INTEGRATING (its submit
   * checks the claim itself) and a blocked one (its block stays for a person; the builder check catches it when it
   * resumes). An active task whose claim_beat_at is older than claimHeartbeatMinutes has its claim comment edited
   * (heartbeat), so a takeover never finds it idle. One comment read covers both.
   */
  keepClaims() {
    const startUp = !this.claimsVerified;
    this.claimsVerified = true;
    const everyMs = (this.cfg.claimHeartbeatMinutes ?? 60) * 60_000;
    const beatAt = (t) => Number(t.claim_beat_at) || Date.parse(t.claim_beat_at ?? '') || 0;
    for (const t of this.store.tasks("claim_comment_id IS NOT NULL AND issue IS NOT NULL AND status NOT IN ('CLAIMED_ELSEWHERE', 'INTEGRATED', 'CANCELLED')")) {
      const beat = ACTIVE.includes(t.status) && now() - beatAt(t) >= everyMs;
      const check = startUp && t.status !== 'INTEGRATING' && !BLOCKED_STATES.includes(t.status);
      if (beat || check) this.checkClaim(t, check ? 'start' : 'heartbeat', { beat });
    }
  }

  /**
   * Re-reads the issue's claims (`why`: start, heartbeat or builder). Still the winner: true, and with `beat` the claim
   * comment is rewritten from the parsed claim (nonce, host, kind and supersedes kept, a beat added) and claim_beat_at
   * stored. Another winner: loseClaim and false; a SUBMITTED task only gets one claim_contested warning. An INTEGRATING
   * task loses its claim like any other when `why` is 'submit' (nothing is pushed or marked ready for someone else's
   * issue); its heartbeat still only warns. A gh error is never "not mine": one claim_error per message, and true.
   */
  checkClaim(t, why, { beat = false } = {}) {
    const gh = this.ghRun();
    const slug = this.cfg.repo;
    try {
      const v = verifyClaim(gh, { slug, issue: t.issue, claim: { id: t.claim_comment_id } });
      if (!v.mine) {
        if (t.status === 'SUBMITTED' || (t.status === 'INTEGRATING' && why !== 'submit')) {
          this.noteOnce(`claim_contested:${t.id}:${v.winner?.id ?? 'none'}`, 'warn', 'claim_contested',
            { task: t.id, issue: t.issue, winner: describeClaim(v.winner), during: why });
          return true;
        }
        this.loseClaim(t, v.winner, why);
        return false;
      }
      if (beat) {
        const own = v.state.claims.find((c) => c.id === Number(t.claim_comment_id));
        heartbeatClaim(gh, { slug, issue: t.issue, claim: own });
        const at = now();
        this.store.updateTask(t.id, { claim_beat_at: at });
        t.claim_beat_at = at;
      }
      return true;
    } catch (err) {
      const msg = errorText(String(err?.message ?? err), 1000);
      this.noteOnce(`claim_check:${t.id}:${msg}`, 'warn', 'claim_error', { task: t.id, issue: t.issue, during: why, error: msg });
      return true;
    }
  }

  /**
   * The task's claim is no longer the winner: it becomes CLAIMED_ELSEWHERE (claim comment and beat cleared; the nonce is
   * kept, so a later claimForStart reuses our old claim or supersedes it), its steps stop as `task cancel` stops them, and
   * one claim_lost event names the winner. recheckClaims returns it to READY once the issue is free again.
   */
  loseClaim(t, winner, why) {
    const reason = winner ? `issue #${t.issue} is claimed by ${describeClaim(winner)}`
      : `the claim of issue #${t.issue} (comment ${t.claim_comment_id}) is no longer live`;
    const runs = this.store.tx(() => {
      if (!this.setStatus(t, 'CLAIMED_ELSEWHERE', { blocked_reason: reason, waiting_on: null, claim_comment_id: null, claim_beat_at: null })) return null;
      const open = cancelTaskSteps(this.store, t.id);
      this.store.event('warn', 'claim_lost', { task: t.id, issue: t.issue, winner: describeClaim(winner), during: why });
      return open;
    });
    for (const r of runs ?? []) {
      this.cleanupProcs(r, 'cancelled (claim lost)', (cleaned) => { if (!sessionHandled(r, cleaned)) killRunTree(r); });
      this.children.delete(r.id);
      this.watch.delete(r.id);
    }
    return runs != null;
  }

  /**
   * Branch task/<id> in <worktreesDir>/<id> from a fresh <remote>/<base> (freshBaseTip, #311); reuses both when they
   * exist. With no local branch but a remote task/<id> (another clone's work: a stale claim taken over, or this clone's
   * own after its branch went), the branch starts from that remote tip (event worktree_from_remote), so the push
   * fast-forwards and the open PR carries on. A remote that cannot be asked throws `transient` (startWork cools down).
   */
  async prepareWorktree(t) {
    const branch = `task/${t.id}`;
    const wt = t.worktree ?? path.join(this.cfg.worktreesDir, t.id);
    const repo = this.cfg.repoRoot;
    const baseHead = this.freshBaseTip(t);
    if (existsSync(wt)) {
      const b = currentBranch(wt);
      if (b !== branch) throw new Error(`${wt} exists but is on "${b || 'a detached HEAD'}", not ${branch}`);
    } else if (branchExists(repo, branch)) {
      git(repo, ['worktree', 'add', wt, branch]);
    } else {
      const start = this.remoteTaskTip(t, branch) ?? baseHead;
      git(repo, ['worktree', 'add', '--no-track', '-b', branch, wt, start]);
    }
    const base = t.base_sha ?? (git(wt, ['merge-base', 'HEAD', baseHead], { allowFail: true }).stdout || baseHead);
    if (this.cfg.npmInstall && existsSync(path.join(wt, 'package.json')) && !existsSync(path.join(wt, 'node_modules'))) {
      this.store.event('info', 'npm_install', { task: t.id, command: label(this.cfg.npmInstallCommand) });
      const r = await runCommand(this.cfg.npmInstallCommand, { cwd: wt, env: this.checkEnv(`install-${t.id}`), timeoutMs: this.cfg.checkTimeoutMinutes * 60_000 });
      if (r.code !== 0) throw new Error(`${label(this.cfg.npmInstallCommand)} failed (exit ${r.code}): ${tail(r.output, 2000)}`);
    }
    this.store.event('info', 'worktree_ready', { task: t.id, worktree: wt, branch, base });
    return { branch, worktree: wt, base_sha: base };
  }

  /**
   * The sha of <remote>'s task/<id>, fetched into refs/remotes/<remote>/task/<id>; null when the remote has no such
   * branch. ls-remote decides (git's own exit code, no message text). A remote that cannot be asked, or a fetch that
   * fails, throws; `transient` is set when lib/transient.mjs reads the output as a passing network or server problem
   * (startWork cools the task down), otherwise the block waits for a founder.
   */
  remoteTaskTip(t, branch) {
    const { remote } = this.cfg;
    const ref = taskPushRef(branch);
    const have = remoteRef(this.cfg.repoRoot, remote, ref);
    const fail = (what, text) => Object.assign(new Error(`could not ${what} ${branch} on ${remote}: ${errorText(text, 500)}`), { transient: isTransient(text) });
    if (!have.ok) throw fail('ask for', have.error);
    if (!have.sha) return null;
    const tracking = `refs/remotes/${remote}/${branch}`;
    const f = git(this.cfg.repoRoot, ['fetch', '--no-tags', remote, `+${ref}:${tracking}`], { allowFail: true, timeoutMs: 300_000 });
    if (f.code !== 0) throw fail('fetch', f.stderr || f.stdout);
    const sha = revParse(this.cfg.repoRoot, tracking);
    if (!sha) throw fail('read the fetched', tracking);
    this.store.event('info', 'worktree_from_remote', { task: t.id, branch, sha });
    return sha;
  }

  /**
   * An integration check's or npm install's environment: its own TEMP under tempRoot (a name too long for Windows paths
   * shortened, tempFolderName), no session variables of either name (CLAUDE_SUPERVISED_*, CLAUDE_PROGRAM_* including
   * the failpoints) and no CLAUDE_CTX_* (NOT_INHERITED), so the tests it runs behave as in a shell; on Windows Git
   * for Windows' bash folders first on PATH when bash is not on it (withGitBash).
   */
  checkEnv(name) {
    const dir = path.join(this.tempRoot, tempFolderName(this.tempRoot, name));
    mkdirSync(dir, { recursive: true });
    return { ...withGitBash(envWithout(process.env, NOT_INHERITED)), TEMP: dir, TMP: dir, TMPDIR: dir };
  }

  /**
   * A session's environment: this process's without any inherited session variables (of this version's names or the
   * CLAUDE_PROGRAM_* ones older versions set and read) or CLAUDE_CTX_* (NOT_INHERITED), with Git for Windows' bash
   * folders on PATH as for a check, then CLAUDE_SUPERVISED_* for this step and run, and a private TEMP/TMP/TMPDIR under
   * tempRoot (the folder itself is made at launch). Nothing else: no variable that changes how the repo's tests behave.
   */
  sessionEnv(step, runNo) {
    const tmp = this.stepTmp(step.id);
    return {
      ...withGitBash(envWithout(process.env, NOT_INHERITED)), CLAUDE_SUPERVISED_STATE_DIR: this.stateDir, CLAUDE_SUPERVISED_TASK: step.task_id ?? '',
      CLAUDE_SUPERVISED_STEP: String(step.id), CLAUDE_SUPERVISED_ROLE: step.role, CLAUDE_SUPERVISED_PURPOSE: step.purpose,
      CLAUDE_SUPERVISED_ATTEMPT: String(step.attempt), CLAUDE_SUPERVISED_RUN: String(runNo), TEMP: tmp, TMP: tmp, TMPDIR: tmp,
    };
  }

  // ---- launching runs ---------------------------------------------------------------------------------------------
  /** The pause that holds launches now, or null. A usage pause that has ended is cleared here (event `resumed`). */
  launchHold() {
    const sup = this.store.supervisorRow();
    if (sup.paused_until && sup.paused_until <= now()
      && this.store.run('UPDATE supervisor SET paused_until = NULL, pause_reason = NULL WHERE id = 1 AND paused_until = ?', sup.paused_until)) {
      this.store.event('info', 'resumed', { reason: sup.pause_reason });
    }
    return activePauses(this.store)[0] ?? null;
  }

  launchSteps() {
    this.checkCredential();
    if (this.launchHold()) return;
    const usage = this.store.metaJson('usage');
    if (usage?.utilization != null && usage.utilization >= this.cfg.usageCeiling && usage.resetsAt && usage.resetsAt * 1000 > now()) {
      this.holdForCeiling(usage);
      return;
    }
    if (this.store.meta('ceiling_since')) this.store.setMeta('ceiling_since', null);
    let live = this.openRuns().length;
    const integrating = Boolean(this.integrationJob || this.store.get("SELECT 1 FROM tasks WHERE status = 'INTEGRATING'"));
    let coordLive = Boolean(this.store.get("SELECT 1 FROM runs r JOIN steps s ON s.id = r.step_id WHERE r.ended_at IS NULL AND s.role = 'coordinator'"));
    for (const step of this.store.steps("status = 'queued' AND next_run_at <= ?", now())) {
      if (live >= this.cfg.maxSessions) break;
      if (step.role === 'coordinator' && (integrating || coordLive)) continue;
      if (this.store.get('SELECT 1 FROM runs WHERE step_id = ? AND ended_at IS NULL', step.id)) continue;
      const t = step.task_id ? this.store.task(step.task_id) : null;
      if (step.role !== 'coordinator' && !this.stillWanted(t, step)) {
        this.store.updateStep(step.id, { status: 'cancelled', ended_at: now() });
        continue;
      }
      // #311: a builder step starts only while its task still holds the issue's claim (a lost claim stops the task)
      if (step.role === 'builder' && t?.claim_comment_id && t.issue != null && !this.checkClaim(t, 'builder')) continue;
      if (this.launch(step, t)) {
        live++;
        if (step.role === 'coordinator') coordLive = true;
      }
    }
  }

  /**
   * Utilization at or above usageCeiling holds launches until the window resets, but no longer than maxPauseHours:
   * after that every queued step fails as an environment block (like a usage limit beyond the bound), so the owner
   * sees it and `run --until-idle` ends.
   */
  holdForCeiling(usage) {
    let since = Number(this.store.meta('ceiling_since')) || 0;
    if (!since) { since = now(); this.store.setMeta('ceiling_since', String(since)); }
    this.noteOnce(`ceiling:${usage.resetsAt}`, 'warn', 'usage_ceiling', { utilization: usage.utilization, resetsAt: usage.resetsAt, since });
    if (now() - since <= this.cfg.maxPauseHours * 3_600_000) return;
    const reason = `launches were held for more than maxPauseHours (${this.cfg.maxPauseHours} h): usage ${usage.utilization} >= ` +
      `usageCeiling ${this.cfg.usageCeiling} until the window resets at ${iso(usage.resetsAt * 1000)}`;
    for (const { id } of this.store.all("SELECT id FROM steps WHERE status = 'queued' ORDER BY id")) {
      this.store.tx(() => {
        const step = this.store.step(id);
        if (step.status !== 'queued') return; // cancelled by the block of its task a moment ago
        this.applyDecision(step, step.task_id ? this.store.task(step.task_id) : null, { kind: 'fail', blockedKind: 'environment', bound: true, reason });
      });
    }
  }

  stillWanted(t, step) {
    if (!t) return false;
    if (step.role === 'builder') return t.status === 'BUILDING';
    return t.status === 'REVIEWING' && step.sha === t.reviewed_sha;
  }

  launch(step, task) {
    // Reviewer and qa run in the pinned harness (step.cwd) with the task worktree added. A pinned folder that is gone
    // (a cleaned state dir) is replaced by this process's harness, and the session starts fresh: a conversation is
    // resumable only from the folder it started in.
    const review = step.role === 'reviewer' || step.role === 'qa';
    let cwd = step.cwd;
    let moved = false;
    // never a folder outside the pinned harness (a step queued by an older version pointed at the task worktree)
    if (review && (!cwd || !existsSync(cwd) || !isUnder(cwd, pinnedRoot(this.stateDir)))) { cwd = this.harnessDir(); moved = true; }
    const addDir = review ? task?.worktree : null;
    const missing = !cwd || !existsSync(cwd) ? cwd : review && (!addDir || !existsSync(addDir)) ? addDir : null;
    if (missing !== null) {
      this.store.tx(() => this.applyDecision(step, task, { kind: 'fail', blockedKind: 'environment', reason: `working folder ${missing} is missing` }));
      return false;
    }
    if (moved) this.store.updateStep(step.id, { cwd });
    if (step.role === 'builder' || step.role === 'coordinator') {
      const lock = this.writerLock(cwd);
      if (lock.foreign) { this.noteOnce(`foreign:${step.id}`, 'warn', 'writer_lock_foreign', { task: step.task_id, step: step.id, dir: cwd, holder: String(lock.held.session_id).slice(0, 8) }); return false; }
    }
    if (!review) this.releaseOurLock(cwd); // the pinned harness is no checkout (it may sit inside the git dir)
    const mode = !moved && step.next_mode === 'resume' && step.session_id ? 'resume' : 'fresh';
    const prompt = mode === 'resume' ? (step.next_prompt || render('continue'))
      : moved && step.session_id ? this.freshPrompt(step, task) : (step.next_prompt || step.prompt);
    const runNo = (this.store.get('SELECT MAX(run_no) n FROM runs WHERE step_id = ?', step.id)?.n ?? 0) + 1;
    const launchId = mode === 'fresh' ? uuid() : step.session_id;
    const outFile = path.join(this.runsDir, `step-${step.id}-run-${runNo}.jsonl`);
    const tmp = this.stepTmp(step.id);
    const env = this.sessionEnv(step, runNo);
    const args = this.buildArgs(step, task, mode, launchId, prompt, addDir);
    // Record the run before the process exists, so a crash right after the spawn still leaves a trace. The step and its
    // task are read again inside that transaction: a task cancelled (or moved on) since this tick read it gets no session.
    const runId = this.store.tx(() => {
      // A stop that arrived after this tick read the flag: no new session. The CLI's stop --now requeues the step it
      // interrupts, and without this check the rest of the tick launched it again, after the CLI's cleanup (CI run
      // 47495529227 left that session's detached grandchild running). BEGIN IMMEDIATE orders this check and the CLI's
      // write: either the flag is seen here, or the run exists before the CLI looks for open runs.
      if (this.store.supervisorRow()?.stop_requested) return null;
      const cur = this.store.step(step.id);
      if (cur?.status !== 'queued') return null;
      const fresh = step.task_id ? this.store.task(step.task_id) : null;
      if (step.task_id && (step.role === 'coordinator' ? fresh?.status === 'CANCELLED' : !this.stillWanted(fresh, cur))) {
        this.store.updateStep(step.id, { status: 'cancelled', ended_at: now() });
        return null;
      }
      const id = Number(this.store.prep('INSERT INTO runs(step_id, run_no, mode, launch_id, session_id, out_file, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(step.id, runNo, mode, launchId, launchId, outFile, now()).lastInsertRowid);
      this.store.updateStep(step.id, { status: 'running', next_prompt: null });
      return id;
    });
    if (runId == null) return false;
    mkdirSync(tmp, { recursive: true });
    writeFileSync(outFile, '');
    const [bin, ...pre] = this.cfg.claudeBin;
    let child;
    try { child = spawnDetached(bin, [...pre, ...args], { cwd, env, outFile }); } catch (err) { child = null; this.store.event('error', 'spawn_failed', { step: step.id, error: err.message }); }
    if (child?.pid) {
      this.store.run('UPDATE runs SET pid = ? WHERE id = ?', child.pid, runId);
      // one object per child, changed in place: a cleanup in flight holds it to see whether the child has exited
      const state = { exited: false, code: null };
      this.children.set(runId, state);
      child.on('exit', (code) => { state.exited = true; state.code = code; });
    } else {
      this.children.set(runId, { exited: true, code: -1 });
      this.store.event('error', 'spawn_failed', { task: step.task_id, step: step.id, bin });
    }
    this.initWatch({ id: runId, out_file: outFile, started_at: now() });
    this.store.event('info', 'run_started', { task: step.task_id, step: step.id, run: runId, runNo, mode, role: step.role, purpose: step.purpose,
      model: step.model, effort: step.effort, pid: child?.pid ?? null });
    return true;
  }

  buildArgs(step, task, mode, id, prompt, addDir = null) {
    // A supervised coordinator changes the queue through the CLI; the supervisor dispatches the sessions, never it.
    const disallowed = [...BASE_DISALLOWED_TOOLS, ...(task?.allow_web ? [] : WEB_TOOLS), ...(step.role === 'coordinator' ? ['Agent'] : [])];
    return ['-p', '--agent', step.role, '--model', step.model, '--effort', step.effort, '--permission-mode', 'auto',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--output-format', 'stream-json', '--verbose',
      '--json-schema', loadSchema(step.role).text, '--max-budget-usd', String(this.cfg.budgetUsd[step.role] ?? 10),
      '--disallowedTools', disallowed.join(' '), ...(addDir ? ['--add-dir', addDir] : []),
      ...(mode === 'fresh' ? ['--session-id', id] : ['--resume', id]), prompt];
  }

  /** The guard's writer lock (<git dir>/claude-writer.json) in a worktree: ours (a session we launched) or foreign. */
  writerLock(dir, gd = gitDir(dir)) {
    if (!gd) return { held: null };
    const file = path.join(gd, WRITER_LOCK);
    const held = parseJson(existsSync(file) ? readFileSync(file, 'utf8') : '', null);
    if (!held?.session_id) return { file, held: null };
    const sid = String(held.session_id);
    const ours = Boolean(this.store.get('SELECT 1 FROM runs WHERE session_id = ? OR launch_id = ? LIMIT 1', sid, sid));
    const live = Boolean(this.store.get('SELECT 1 FROM runs WHERE (session_id = ? OR launch_id = ?) AND ended_at IS NULL LIMIT 1', sid, sid));
    const fresh = now() - Date.parse(held.at) < WRITER_LOCK_STALE_MS;
    return { file, held, ours, live, foreign: !ours && fresh };
  }

  /** Frees the writer lock of a session this supervisor launched once that session has ended (a new session id would be refused). */
  releaseOurLock(dir, gd = undefined) {
    if (!dir || !existsSync(dir)) return;
    const l = this.writerLock(dir, gd);
    if (l.held && l.ours && !l.live) {
      try { unlinkSync(l.file); } catch { return; }
      this.store.event('info', 'writer_lock_released', { dir, session: String(l.held.session_id).slice(0, 8) });
    }
  }

  // ---- external side effects (ledger first, then the real system) -------------------------------------------------
  pushOnce(cwd, dstRef, sha, task) {
    const branch = dstRef.replace(/^refs\/heads\//, '');
    const key = `push:${branch}:${sha}`;
    if (this.store.ledgerGet(key)) return { ok: true };
    if (remoteSha(cwd, this.cfg.remote, dstRef) === sha) {
      this.store.ledgerSet(key, { sha, dst: dstRef, verified: 'remote' });
      return { ok: true };
    }
    this.store.event('info', 'push_attempt', { task, dst: dstRef, sha });
    const r = push(cwd, this.cfg.remote, sha, dstRef);
    if (r.code !== 0 && remoteSha(cwd, this.cfg.remote, dstRef) !== sha) {
      const error = errorText(r.stderr || r.stdout, 2000);
      return { ok: false, error, transient: isTransient(error) };
    }
    fault('after_push_branch');
    this.store.ledgerSet(key, { sha, dst: dstRef, verified: 'pushed' });
    return { ok: true };
  }

  /**
   * A task's push runs again on the next ticks while it is BUILDING (or REVIEWING a newer head), so a transient failure
   * is retried there once its wait is over (scheduleRetry); the same sha, never forced, the pre-push hook every time.
   */
  pushTask(t, sha) {
    if (!this.cfg.push) return true;
    const dst = `refs/heads/task/${t.id}`;
    const key = `push:task/${t.id}:${sha}`;
    if (this.retryWaiting(key)) return false;
    const r = this.pushOnce(t.worktree, dst, sha, t.id);
    if (r.ok) { this.dropRetry(key); return true; }
    if (r.transient && this.scheduleRetry(key, { task: t.id, op: 'push', dst, sha }, r.error)) return false;
    // No retry record outlives the block (say a 502, then a protected branch): the round after an unblock or a
    // cool-down counts its retries from 1 again.
    this.dropRetry(key);
    const tries = r.transient ? ` (transient, ${(this.cfg.transientRetrySeconds ?? []).length + 1} tries)` : '';
    this.blockTask(t, 'BLOCKED', 'environment', `pushing task/${t.id} failed${tries}: ${r.error}`, {}, { transient: r.transient });
    return false;
  }

  // ---- transient GitHub / network failures (issue #62; lib/transient.mjs says which) ------------------------------
  /**
   * For a call the tick loop makes again by itself (a task push, a PR call): records when the next try is due, after
   * transientRetrySeconds[n] (meta netretry:<key>), with a transient_retry event, and returns true; once they are spent
   * it drops the record (a later round starts afresh) and returns false, and the caller reports or blocks as before.
   */
  scheduleRetry(key, detail, error) {
    const waits = this.cfg.transientRetrySeconds ?? [];
    const attempt = (this.store.metaJson(`netretry:${key}`)?.attempt ?? 0) + 1;
    if (attempt > waits.length) { this.dropRetry(key); return false; }
    const inSec = waits[attempt - 1];
    this.store.setMeta(`netretry:${key}`, { ...detail, attempt, nextAt: now() + inSec * 1000 });
    this.store.event('warn', 'transient_retry', { ...detail, attempt, of: waits.length + 1, inSec, error: errorText(error, 500) });
    return true;
  }

  retryWaiting(key) { return (this.store.metaJson(`netretry:${key}`)?.nextAt ?? 0) > now(); }

  dropRetry(key) { this.store.deleteMeta(`netretry:${key}`); }

  /**
   * For a call inside a submit (the task branch push): tries attempt() (it returns {ok, error, transient})
   * again after each transient failure, awaiting transientRetrySeconds[n] in tick-sized naps (the tick loop and the
   * heartbeat go on meanwhile), an event each. Returns the last result with its number of tries, or {aborted: true}
   * when the supervisor stops, is asked to stop or loses the lock while it waits: the integration stays INTEGRATING
   * and its re-entry picks it up.
   */
  async withRetries(detail, attempt) {
    const waits = this.cfg.transientRetrySeconds ?? [];
    for (let i = 0; ; i++) {
      const r = attempt();
      if (r.ok || !r.transient || i >= waits.length) return { ...r, tries: i + 1 };
      this.store.event('warn', 'transient_retry', { ...detail, attempt: i + 1, of: waits.length + 1, inSec: waits[i], error: errorText(r.error, 500) });
      const until = now() + waits[i] * 1000;
      while (now() < until) {
        if (this.exitCode != null || this.lost || this.stopRequested) return { ok: false, aborted: true };
        await sleep(Math.max(1, Math.min(this.cfg.tickMs, until - now())));
      }
      if (this.exitCode != null || this.lost || this.stopRequested) return { ok: false, aborted: true };
      this.assertOwner();
    }
  }

  /** PR calls waiting for a transient retry (ensurePr / commentPr scheduled them), made once their wait is over. */
  retryGithub() {
    for (const { key, value } of this.store.metaWithPrefix('netretry:gh:')) {
      if (!value || (value.nextAt ?? 0) > now()) continue;
      const t = this.store.task(value.task);
      if (!t || t.status === 'CANCELLED') { this.store.deleteMeta(key); continue; }
      if (value.kind === 'pr') { this.store.deleteMeta(key); continue; } // an old staging-PR retry: the PR comes from submit now
      this.commentPr(t, value.sha, value.text ?? '');
    }
  }

  /**
   * A failed gh call of commentPr: a transient one is retried later (retryGithub). Any other, or one that
   * outlasted its retries, is reported once and its retry record dropped, so retryGithub does not make it again (a
   * 502, then a 401 on the retry, is one github_error, not a call every tick).
   */
  ghFailed(t, key, op, r, detail) {
    const error = r.stderr || r.stdout;
    const transient = isTransient(error);
    if (transient && this.scheduleRetry(key, { task: t.id, op, ...detail }, error)) return;
    this.dropRetry(key);
    this.store.event('warn', 'github_error', { task: t.id, op, error: errorText(error, 500),
      ...(transient ? { transient: true, tries: (this.cfg.transientRetrySeconds ?? []).length + 1 } : {}) });
  }

  /** The devflow-lib-shaped gh runner (lib/gh.mjs): gh(args, { input, timeout }) -> { code, out, err }. */
  ghRun() { return (this.ghRunner ??= makeGh(this.cfg)); }

  gh(args) {
    const r = this.ghRun()(args);
    return { code: r.code, stdout: r.out, stderr: r.err };
  }

  commentPr(t, sha, text) {
    const rkey = `gh:comment:${t.id}:${sha}`;
    const pr = t.pr ?? this.store.ledgerGet(`pr:task/${t.id}`)?.number;
    if (!pr) {
      // The PR itself waits for a transient retry: the comment waits with it (retryGithub tries it each tick), and is
      // dropped as before once the PR is given up.
      if (this.store.metaJson(`netretry:gh:pr:${t.id}`)) {
        this.store.setMeta(`netretry:${rkey}`, { task: t.id, op: 'pr comment', kind: 'comment', sha, text,
          attempt: this.store.metaJson(`netretry:${rkey}`)?.attempt ?? 0, nextAt: now() });
      } else this.dropRetry(rkey);
      return;
    }
    const key = `prcomment:review:${t.id}:${sha}`;
    if (this.store.ledgerGet(key)) { this.dropRetry(rkey); return; }
    if (this.retryWaiting(rkey)) return;
    const marker = `<!-- claude-program ${key} -->`;
    const view = this.gh(['pr', 'view', String(pr), '--json', 'comments', ...repoArgs(this.cfg)]);
    if (view.code === 0 && (parseJson(view.stdout, {})?.comments ?? []).some((c) => String(c.body ?? '').includes(marker))) {
      this.store.ledgerSet(key, { pr, verified: 'github' });
      this.dropRetry(rkey);
      return;
    }
    const bodyFile = path.join(this.tmpDir, `comment-${t.id}.md`);
    writeFileSync(bodyFile, `Supervisor review of \`${sha.slice(0, 10)}\`\n\n${text}\n\n${marker}\n`);
    this.store.event('info', 'pr_comment_attempt', { task: t.id, pr });
    const c = this.gh(['pr', 'comment', String(pr), '--body-file', bodyFile, ...repoArgs(this.cfg)]);
    if (c.code !== 0) return this.ghFailed(t, rkey, 'pr comment', c, { kind: 'comment', sha, text });
    this.store.ledgerSet(key, { pr, verified: 'posted' });
    this.dropRetry(rkey);
  }

  // ---- submit (serial, one task at a time) -------------------------------------------------------------------------
  /**
   * Starts the next submit (#311): every task goes to main through its own PR. An old issue-less row already past READY (the
   * READY start loop blocks a new one before it starts) cannot be submitted by PR and is blocked for the owner.
   */
  startIntegration() {
    if (this.integrationJob) return;
    if (this.store.get("SELECT 1 FROM runs r JOIN steps s ON s.id = r.step_id WHERE r.ended_at IS NULL AND s.role = 'coordinator'")) return;
    const t = this.store.tasks("status = 'INTEGRATING'")[0] ?? this.store.tasks("status = 'ACCEPTED'")[0];
    if (!t) return;
    if (!this.submitsByPr(t)) {
      this.blockTask(t, 'BLOCKED', 'owner', 'cannot be submitted: it has no GitHub issue, and every task goes to main through its own pull request ' +
        '(#311, D81). Nothing was merged or pushed. Cancel this task and queue it again from an issue labelled runner.');
      return;
    }
    // A retried gh error waits ciPollSeconds; nothing else starts meanwhile.
    if (t.status === 'INTEGRATING' && ((this.submitTryAt ??= new Map()).get(t.id) ?? 0) > Date.now()) return;
    if (t.status === 'ACCEPTED' && !this.setStatus(t, 'INTEGRATING')) return;
    this.integrationJob = this.submit(t.id)
      .catch((err) => {
        try { this.submitCrashed(t.id, err); } catch (e) { process.stderr.write(`[supervisor] submit recovery: ${e?.message ?? e}\n`); }
      })
      .finally(() => { this.integrationJob = null; });
  }

  /**
   * <remote>/<base> after a fetch (#311). A failed fetch falls back to the tip last fetched (event base_fetch_failed once
   * per message); with no tip at all it throws.
   */
  freshBaseTip(t) {
    const { remote, base } = this.cfg;
    const f = git(this.cfg.repoRoot, ['fetch', '--no-tags', remote, `+refs/heads/${base}:refs/remotes/${remote}/${base}`], { allowFail: true, timeoutMs: 300_000 });
    if (f.code !== 0) this.noteOnce(`base_fetch:${f.stderr}`, 'warn', 'base_fetch_failed', { task: t.id, error: errorText(f.stderr || f.stdout, 500) });
    const sha = revParse(this.cfg.repoRoot, `refs/remotes/${remote}/${base}`);
    if (!sha) throw new Error(`${remote}/${base} is not known here (fetch: ${errorText(f.stderr || f.stdout || 'ok', 300)})`);
    return sha;
  }

  /**
   * The draft PR of an issue-driven task (#311), right after its worktree is ready: ledger pr:task/<id>; an open PR of
   * the branch is reused; none: an empty spec commit when the branch has no commit of its own, the push (task/* only),
   * then gh pr create --draft into <base> with Closes #<issue> and the Scope block. Stores pr and pr_url. A gh or push
   * error: event pr_error once per message, false, tried again at most every ciPollSeconds. A refusal no retry changes
   * (isPermanent, B3c-S4b) blocks the task once instead: GitHub's (gh pr list / pr create / api user) for the owner, a
   * refused push as environment; the wait is cleared, so a task unblock tries at once. True when the PR exists.
   */
  ensureDraftPr(t, prep) {
    const branch = prep.branch ?? `task/${t.id}`;
    const key = `pr:${branch}`;
    const keep = (number, url, verified) => {
      this.store.tx(() => { this.store.ledgerSet(key, { number, url, verified }); this.store.updateTask(t.id, { pr: number, pr_url: url }); });
      Object.assign(t, { pr: number, pr_url: url });
      return true;
    };
    const have = this.store.ledgerGet(key);
    if (have?.number) return t.pr === have.number ? true : keep(have.number, have.url ?? null, have.verified ?? 'ledger');
    this.prTryAt ??= new Map();
    if ((this.prTryAt.get(t.id) ?? 0) > Date.now()) return false;
    const gh = this.ghRun();
    try {
      const list = gh(['pr', 'list', '--head', branch, '--state', 'all', '--json', 'number,url,state', '--limit', '20', ...repoArgs(this.cfg)]);
      if (list.code !== 0) throw new GhError('pr list', list);
      const open = (parseJson(list.out, []) ?? []).find((p) => String(p.state).toUpperCase() === 'OPEN' && p.number);
      if (open) { this.store.event('info', 'pr_reused', { task: t.id, pr: open.number, head: branch }); return keep(open.number, open.url ?? null, 'github'); }
      const wt = prep.worktree ?? t.worktree;
      const files = t.files ?? [];
      const migrations = files.filter((f) => /(?:^|\/)migrations\/\d{3,}_[^/*?]+$/.test(f)).map((f) => f.split('/').pop());
      const scope = { subsystems: [...subsystemsFor(files)], paths: files, interfaces: [...interfacesFor(files).keys()], migrations };
      const baseSha = prep.base_sha ?? t.base_sha;
      const login = this.ghLogin();
      const meta = { issue: t.issue, title: t.title, scope, base: this.cfg.base, baseSha, login, host: os.hostname() };
      if (revParse(wt, 'HEAD') === baseSha) git(wt, ['commit', '--allow-empty', '-q', '-m', specMessage(meta)]);
      const head = revParse(wt, 'HEAD');
      if (this.cfg.push) {
        const r = this.pushOnce(wt, taskPushRef(branch), head, t.id);
        if (!r.ok) throw Object.assign(new Error(`pushing ${branch} failed: ${r.error}`), { pushError: r.error });
      }
      const bodyFile = path.join(this.tmpDir, `pr-${t.id}.md`);
      writeFileSync(bodyFile, prBody(meta));
      this.store.event('info', 'pr_create_attempt', { task: t.id, head: branch, base: this.cfg.base, draft: true });
      const c = gh(['pr', 'create', '--draft', '--base', this.cfg.base, '--head', branch, '--title', withoutClosingKeywords(t.title), '--body-file', bodyFile,
        '--label', 'status:in-progress', ...repoArgs(this.cfg)]);
      if (c.code !== 0) throw new GhError('pr create', c);
      const url = c.out.split(/\s+/).filter(Boolean).pop() ?? '';
      const number = Number(/\/pull\/(\d+)/.exec(url)?.[1]) || null;
      if (!number) throw new Error(`gh pr create printed no PR URL: ${errorText(c.out, 300)}`);
      fault('after_pr_create');
      this.store.event('info', 'pr_created', { task: t.id, pr: number, head: branch, base: this.cfg.base });
      return keep(number, url, 'created');
    } catch (err) {
      const msg = errorText(String(err?.message ?? err), 1000);
      if (err?.pushError != null && isPermanent(err.pushError)) {
        this.prTryAt.delete(t.id);
        this.blockTask(t, 'BLOCKED', 'environment', String(err.message));
        return false;
      }
      if (err instanceof GhError && isPermanent(msg)) {
        this.prTryAt.delete(t.id);
        this.blockTask(t, 'BLOCKED', 'owner', `GitHub refused ${ghOp(err)} for ${branch}: ${ghDetail(msg)}. ${GH_FIX}`);
        return false;
      }
      this.noteOnce(`pr_error:${t.id}:${msg}`, 'warn', 'pr_error', { task: t.id, issue: t.issue, error: msg });
      this.prTryAt.set(t.id, Date.now() + (this.cfg.ciPollSeconds ?? 60) * 1000);
      return false;
    }
  }

  /** The base branch's sha (#311): <remote>/<base> as last fetched, else the local <base>; null when neither exists. */
  baseTip() {
    return revParse(this.cfg.repoRoot, `refs/remotes/${this.cfg.remote}/${this.cfg.base}`)
      ?? revParse(this.cfg.repoRoot, `refs/heads/${this.cfg.base}`);
  }

  /** True when the task can be submitted by its own PR (#311): it has an issue (the runner always works on GitHub `repo`). */
  submitsByPr(t) {
    return t.issue != null;
  }

  /** An unexpected throw from submit(): one integration_error, a leftover merge aborted, and the task BLOCKED (environment). */
  submitCrashed(id, err) {
    if (err instanceof LockLost || this.lost) return; // the new lock holder continues this submit
    const msg = String(err?.message ?? err);
    this.noteOnce(`integration_error:${id}:${msg}`, 'error', 'integration_error', { task: id, error: tail(String(err?.stack ?? err), 3000) });
    const t = this.store.task(id);
    if (!t) return;
    if (t.worktree && existsSync(t.worktree) && revParse(t.worktree, 'MERGE_HEAD')) {
      try { git(t.worktree, ['merge', '--abort']); } catch (e) {
        this.noteOnce(`integration_error:${id}:abort:${e.message}`, 'error', 'integration_error', { task: id, error: `merge --abort failed: ${e.message}` });
      }
    }
    if (t.status === 'INTEGRATING') this.blockTask(t, 'BLOCKED', 'environment', `submitting failed unexpectedly: ${msg}`);
  }

  /**
   * Submits an ACCEPTED-then-INTEGRATING task through its own PR (#311), in its worktree: the integration checks at the
   * head (once per head, ledger `submitchecks:<id>:<head>`), the push of the task branch, one evidence comment (marker
   * `devflow:submit`), `gh pr ready` and the review labels, then SUBMITTED. Every step is safe to run again after a
   * crash; a gh error leaves the task INTEGRATING and retries after ciPollSeconds, but a refusal no retry changes
   * (isPermanent: 401, 403, 404, 422, ...) blocks it for the owner once (B3c-S4b); after task unblock it comes back here
   * and the devflow:submit marker keeps it from commenting twice. The claim and the worktree are kept.
   */
  async submit(id) {
    let t = this.store.task(id);
    if (t?.status !== 'INTEGRATING') return;
    const wt = t.worktree;
    const branch = t.branch ?? `task/${id}`;
    const retryLater = () => (this.submitTryAt ??= new Map()).set(id, Date.now() + (this.cfg.ciPollSeconds ?? 60) * 1000);
    // a gh failure of the PR read or of the comment / ready / labels: a permanent refusal blocks, anything else waits
    const ghFailed = (err) => {
      const msg = errorText(String(err?.message ?? err), 1000);
      if (err instanceof GhError && isPermanent(msg)) {
        this.submitTryAt?.delete(id);
        this.blockTask(t, 'BLOCKED', 'owner', `GitHub refused ${ghOp(err)} on PR #${t.pr}: ${ghDetail(msg)}. ${GH_FIX}`);
        return;
      }
      this.noteOnce(`submit_error:${id}:${msg}`, 'warn', 'submit_error', { task: id, pr: t.pr, error: msg });
      retryLater();
    };

    if (revParse(wt, 'MERGE_HEAD')) git(wt, ['merge', '--abort']);
    const dirty = porcelain(wt).split('\n').map((l) => l.trimEnd()).filter(Boolean);
    if (dirty.length) {
      this.blockTask(t, 'BLOCKED', 'environment', `the worktree ${wt} has uncommitted changes, so it was not submitted:\n${dirty.slice(0, 40).join('\n')}`);
      return;
    }
    if (!this.checkClaim(t, 'submit')) return;
    if (!t.pr) {
      if (!this.ensureDraftPr(t, { worktree: wt, branch, base_sha: t.base_sha })) {
        if (this.store.task(id)?.status === 'INTEGRATING') retryLater(); // a permanent refusal blocked it: no wait to keep
        return;
      }
      t = this.store.task(id);
      if (t?.status !== 'INTEGRATING') return;
    }
    // The PR is read first: closed or merged on GitHub meanwhile (during the build, say), it is settled as the poll
    // settles it (onPrClosed, onPrMerged) and nothing is merged, checked, pushed or commented.
    let prView;
    try {
      const v = this.ghRun()(['pr', 'view', String(t.pr), '--json', 'state,mergedAt,mergeCommit,headRefOid', ...repoArgs(this.cfg)]);
      if (v.code !== 0) throw new GhError('pr view', v);
      prView = parseJson(v.out, null);
      if (!prView || typeof prView !== 'object') throw new Error(`gh pr view ${t.pr}: unreadable answer`);
    } catch (err) {
      ghFailed(err);
      return;
    }
    const prState = String(prView.state ?? '').toUpperCase();
    if (prState === 'MERGED' || prView.mergedAt) {
      const local = revParse(wt, 'HEAD');
      if (prView.headRefOid && prView.headRefOid !== local) this.store.event('warn', 'pr_merged_behind', { task: id, pr: t.pr, head: local, merged: prView.headRefOid });
      this.onPrMerged(t, prView);
      this.submitTryAt?.delete(id);
      return;
    }
    if (prState === 'CLOSED') {
      this.onPrClosed(t);
      this.submitTryAt?.delete(id);
      return;
    }
    // The latest <remote>/<base> is merged into the branch before the checks, so they run on what the PR would merge. A
    // re-entry after a crash finds the merge commit on HEAD (isAncestor) and does not merge twice.
    const { remote, base } = this.cfg;
    const baseRef = `${remote}/${base}`;
    const baseSha = this.freshBaseTip(t);
    if (!isAncestor(wt, baseSha, 'HEAD')) {
      this.assertOwner();
      const m = git(wt, ['merge', '--no-ff', '--no-edit', '-m', `Merge ${baseRef} (${baseSha.slice(0, 10)}) into ${branch}`, baseSha], { allowFail: true });
      if (m.code !== 0) {
        const files = git(wt, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true }).stdout
          .split('\n').map((l) => l.trim()).filter(Boolean);
        git(wt, ['merge', '--abort'], { allowFail: true });
        if (revParse(wt, 'MERGE_HEAD')) {
          this.blockTask(t, 'BLOCKED', 'environment', `merging ${baseRef} (${baseSha}) into ${branch} failed and git merge --abort left MERGE_HEAD in ${wt}`);
          return;
        }
        this.store.event('warn', 'merge_conflict', { task: id, files, base: baseRef, sha: baseSha });
        this.store.tx(() => {
          const n = t.conflict_attempts + 1;
          const findings = render('base-conflict', { branch, base: baseRef, baseSha, files: files.join('\n') || tail(m.stderr || m.stdout, 1500) });
          if (n > this.cfg.maxConflictReworks) this.blockTask(t, 'ENGINEERING_BLOCKED', 'engineering', `merge conflicts ${n} times:\n${findings}`, { conflict_attempts: n });
          else this.setStatus(t, 'REWORK_REQUIRED', { conflict_attempts: n, findings });
        });
        return;
      }
      this.store.event('info', 'base_merged', { task: id, base: baseRef, sha: baseSha });
    }

    const head = revParse(wt, 'HEAD');
    const checksKey = `submitchecks:${id}:${head}`;
    if (!this.store.ledgerGet(checksKey)) {
      for (const [i, check] of this.cfg.integrationChecks.entries()) {
        this.store.event('info', 'integration_check', { task: id, check: label(check) });
        // Recorded while it runs, so a supervisor restarted after a crash kills what is left of it before running it again.
        const onSpawn = (pid) => this.store.setMeta('check_proc', { task: id, check: i, pid, at: now(), argv0: check[0] });
        const r = await runCommand(check, { cwd: wt, env: this.checkEnv(`check-${id}-${i}`), timeoutMs: this.cfg.checkTimeoutMinutes * 60_000, onSpawn });
        this.store.setMeta('check_proc', null);
        if (r.code !== 0) {
          const failures = failureLines(r.output, 4000);
          this.store.event('warn', 'integration_failed', { task: id, check: label(check), code: r.code, failures, output: tail(stripAnsi(r.output), 2000) });
          const findings = render('checks-failed', { check: label(check), code: r.code, head,
            failures: failures ?? '(no line matched FAIL, AssertionError or Error: see the output tail)', output: tail(stripAnsi(r.output), 6000) });
          this.reject(t, findings, 'failed the integration checks');
          return;
        }
      }
      t = this.store.task(id);
      if (t?.status !== 'INTEGRATING') return;
      this.store.ledgerSet(checksKey, { sha: head, at: now() });
      fault('after_submit_checks');
    }

    if (this.cfg.push) {
      this.assertOwner();
      const p = await this.withRetries({ task: id, op: 'push', dst: branch, sha: head }, () => this.pushOnce(wt, taskPushRef(branch), head, id));
      if (p.aborted) return; // stopping: the task stays INTEGRATING; the re-entry pushes again (a no-op when it is there)
      if (!p.ok) {
        this.blockTask(t, 'BLOCKED', 'environment', `pushing ${branch} failed${p.transient ? ` (transient, ${p.tries} tries)` : ''}: ${p.error}`, {}, { transient: p.transient });
        return;
      }
    }

    const gh = this.ghRun();
    const repo = repoArgs(this.cfg);
    const pr = String(t.pr);
    try {
      const v = gh(['pr', 'view', pr, '--json', 'comments,isDraft', ...repo]);
      if (v.code !== 0) throw new GhError('pr view', v);
      const view = parseJson(v.out, {}) ?? {};
      const marker = `<!-- devflow:submit ${JSON.stringify({ task: id, sha: head })} -->`;
      if (!(view.comments ?? []).some((c) => String(c?.body ?? '').includes(marker))) {
        // #311: the pull request is the build log: the builder's entry (the latest; a rework replaces it) follows the checks
        const entry = String(t.build_log_entry ?? '').trim();
        const body = [marker, '## Verification (task runner)', '',
          `- head: ${head}`, `- accepted: ${t.accepted_sha ?? '(none)'}`, `- base: ${t.base_sha ?? '(none)'}`, '',
          ...this.cfg.integrationChecks.map((check) => `- PASS ${label(check)}`),
          ...(entry ? ['', '## Build log', '', entry] : []), ''].join('\n');
        const file = path.join(this.tmpDir, `submit-${id}.md`);
        writeFileSync(file, body);
        const c = gh(['pr', 'comment', pr, '--body-file', file, ...repo]);
        if (c.code !== 0) throw new GhError('pr comment', c);
      }
      fault('after_submit_comment');
      if (view.isDraft) {
        const r = gh(['pr', 'ready', pr, ...repo]);
        if (r.code !== 0) throw new GhError('pr ready', r);
      }
      const e = gh(['pr', 'edit', pr, '--add-label', 'status:needs-review', '--remove-label', 'status:in-progress', ...repo]);
      if (e.code !== 0) throw new GhError('pr edit', e);
    } catch (err) {
      ghFailed(err);
      return;
    }

    if (this.setStatus(t, 'SUBMITTED', { submitted_sha: head })) {
      this.store.event('info', 'submitted', { task: id, issue: t.issue, pr: t.pr, sha: head });
    }
    this.submitTryAt?.delete(id);
  }

  // ---- coordinator steps ------------------------------------------------------------------------------------------
  queueText() {
    const rows = this.store.tasks().map((t) => `- ${t.id} [${t.status}] ${t.title}${t.deps?.length ? ` (deps: ${t.deps.join(', ')})` : ''}` +
      `${t.blocked_reason ? ` — ${tail(t.blocked_reason, 300).replace(/\s+/g, ' ')}` : ''}${t.integrated_sha ? ` @ ${t.integrated_sha.slice(0, 10)}` : ''}`);
    return rows.length ? rows.join('\n') : '(empty)';
  }

  scheduleCoordinator() {
    if (!this.cfg.coordinator?.enabled) return;
    if (this.store.get("SELECT 1 FROM steps WHERE role = 'coordinator' AND status IN ('queued', 'running')")) return;
    const cwd = this.harnessDir(); // the pinned base harness, like reviewer and qa (#311, owner-decided)
    const cli = SUPERVISOR_PATH;
    const blocked = this.store.tasks("triage_needed = 1 AND status IN ('BLOCKED', 'ENGINEERING_BLOCKED')")[0];
    if (blocked) {
      const history = this.store.all('SELECT type, detail FROM events WHERE task_id = ? ORDER BY id DESC LIMIT 12', blocked.id)
        .reverse().map((e) => `- ${e.type} ${eventText(e.detail, 300)}`).join('\n');
      this.store.tx(() => {
        this.store.updateTask(blocked.id, { triage_needed: 0 });
        this.createStep(blocked, 'coordinator', 'triage', { cwd, prompt: render('triage', { id: blocked.id, status: blocked.status,
          kind: blocked.blocked_kind, reason: blocked.blocked_reason, history, task: taskBlock(blocked), cli }) });
      });
      return;
    }
    if (this.integrationJob || this.store.get("SELECT 1 FROM steps WHERE status IN ('queued', 'running')")) return;
    if (this.hasRunnable()) return;
    const all = this.store.tasks();
    if (!all.length) return;
    const fp = sha256(all.map((t) => `${t.id}:${t.status}`).join('|'));
    if (fp === this.store.meta('report_fp')) return;
    const escalations = this.store.all("SELECT detail FROM events WHERE type = 'owner_escalation' ORDER BY id DESC LIMIT 20")
      .map((e) => `- ${tail(e.detail, 400)}`).join('\n') || '(none)';
    this.store.tx(() => {
      this.createStep(null, 'coordinator', 'report', { cwd, prompt: render('wrapup', { queue: this.queueText(), escalations }) });
      this.store.setMeta('report_fp', fp);
    });
  }
}
