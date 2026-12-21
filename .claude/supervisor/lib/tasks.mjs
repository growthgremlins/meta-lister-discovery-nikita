// Task queue input: validation for tasks imported from runner-labelled issues (lib/queue.mjs), seeded by the test
// fixture, or changed by `task update`; and the lane/file overlap rule.
import { now, UserError } from './util.mjs';

// #311: CLAIMED_ELSEWHERE: another session or person holds the issue's claim, so the runner does not start it (a person's
// `task unblock` returns it to READY). SUBMITTED: its PR into the base is open and waits for CI and a founder's merge.
export const STATUSES = ['PENDING', 'READY', 'BUILDING', 'REVIEWING', 'REWORK_REQUIRED', 'ACCEPTED', 'INTEGRATING',
  'SUBMITTED', 'INTEGRATED', 'BLOCKED', 'ENGINEERING_BLOCKED', 'CLAIMED_ELSEWHERE', 'CANCELLED'];
/** Tasks that hold their lanes and files: from the first build until integration (or a block); a SUBMITTED PR too. */
export const ACTIVE = ['BUILDING', 'REVIEWING', 'REWORK_REQUIRED', 'ACCEPTED', 'INTEGRATING', 'SUBMITTED'];
export const TERMINAL = ['INTEGRATED', 'CANCELLED'];
export const BLOCKED_STATES = ['BLOCKED', 'ENGINEERING_BLOCKED'];

export const ID_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const UPDATABLE = ['title', 'kind', 'priority', 'deps', 'lanes', 'files', 'brief', 'acceptance', 'verification',
  'allow_web', 'issue', 'routing', 'max_attempts'];
const ARRAYS = ['deps', 'lanes', 'files', 'acceptance', 'verification'];

const camel = { allowWeb: 'allow_web', maxAttempts: 'max_attempts' };

function normalize(input, { partial }) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new UserError('A task must be a JSON object.');
  const t = {};
  for (const [k, v] of Object.entries(input)) t[camel[k] ?? k] = v;
  const unknown = Object.keys(t).filter((k) => k !== 'id' && !UPDATABLE.includes(k));
  if (unknown.length) throw new UserError(`Unknown task field(s): ${unknown.join(', ')} (status changes go through cancel/unblock).`);
  if (!partial) {
    if (!ID_RE.test(String(t.id ?? ''))) throw new UserError(`Task id "${t.id}" must match ${ID_RE} (it becomes branch task/<id>).`);
    if (!String(t.title ?? '').trim()) throw new UserError(`Task ${t.id} needs a title.`);
  }
  for (const k of ARRAYS) {
    if (k in t && (!Array.isArray(t[k]) || t[k].some((x) => typeof x !== 'string'))) throw new UserError(`Task field ${k} must be an array of strings.`);
  }
  if ('priority' in t && !Number.isInteger(t.priority)) throw new UserError('priority must be an integer (lower runs first).');
  if ('max_attempts' in t && !(Number.isInteger(t.max_attempts) && t.max_attempts > 0)) throw new UserError('max_attempts must be a positive integer.');
  if ('issue' in t && t.issue != null && !Number.isInteger(t.issue)) throw new UserError('issue must be an issue number.');
  if ('allow_web' in t) t.allow_web = t.allow_web ? 1 : 0;
  if ('routing' in t && (typeof t.routing !== 'object' || Array.isArray(t.routing))) throw new UserError('routing must be an object such as {"builder":{"model":"...","effort":"..."}}.');
  return t;
}

export const normalizeNewTask = (input) => normalize(input, { partial: false });
export const normalizePatch = (input) => {
  const t = normalize(input, { partial: true });
  if ('id' in t) throw new UserError('The task id cannot be changed.');
  return t;
};

/** A dependency on a GitHub issue ("#N"), not on a task id: met when that issue's task is INTEGRATED or the issue is closed. */
export const isIssueDep = (d) => /^#\d+$/.test(String(d));
const taskDeps = (t) => (t?.deps ?? []).filter((d) => !isIssueDep(d));

/** Refuses unknown dependencies and cycles across the whole queue ("#N" issue deps are not task ids: skipped). */
export function checkDeps(allTasks) {
  const byId = new Map(allTasks.map((t) => [t.id, t]));
  for (const t of allTasks) {
    for (const d of taskDeps(t)) {
      if (!byId.has(d)) throw new UserError(`Task ${t.id} depends on unknown task ${d}.`);
      if (d === t.id) throw new UserError(`Task ${t.id} depends on itself.`);
    }
  }
  const state = new Map();
  const visit = (id, trail) => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) throw new UserError(`Dependency cycle: ${[...trail, id].join(' -> ')}`);
    state.set(id, 1);
    for (const d of taskDeps(byId.get(id))) visit(d, [...trail, id]);
    state.set(id, 2);
  };
  for (const t of allTasks) visit(t.id, []);
}

/** Inserts one normalized task (normalizeNewTask) as PENDING, with a task_added event. Callers run it inside store.tx. */
export function insertTask(store, t, detail = {}) {
  store.run(`INSERT INTO tasks(id, title, kind, priority, status, deps, lanes, files, brief, acceptance, verification, allow_web, issue,
    routing, max_attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  t.id, t.title, t.kind ?? 'task', t.priority ?? 50, JSON.stringify(t.deps ?? []), JSON.stringify(t.lanes ?? []), JSON.stringify(t.files ?? []),
  t.brief ?? '', JSON.stringify(t.acceptance ?? []), JSON.stringify(t.verification ?? []), t.allow_web ? 1 : 0, t.issue ?? null,
  JSON.stringify(t.routing ?? {}), t.max_attempts ?? 3, now(), now());
  store.event('info', 'task_added', { task: t.id, title: t.title, ...detail });
}

const prefix = (glob) => String(glob).replace(/\\/g, '/').replace(/^\.\//, '').split(/[*?[{]/)[0];
/** Two file scopes overlap when one glob's literal prefix starts with the other's. */
export function filesOverlap(a = [], b = []) {
  for (const x of a) for (const y of b) {
    const px = prefix(x);
    const py = prefix(y);
    if (px.startsWith(py) || py.startsWith(px)) return true;
  }
  return false;
}
/**
 * Files that change what the sessions themselves run on: agent definitions, hooks, settings and skills (.claude/ at any
 * depth), CI workflows, and CLAUDE.md / CLAUDE.local.md at any depth. A task that is not kind "devflow" and touches one
 * (adds, edits, deletes, or renames one away) is blocked for the owner before its push and review. Case-insensitive:
 * a checkout on Windows puts .Claude/x where .claude/x is.
 */
export const isHarnessPath = (p) => {
  const f = String(p).replace(/\\/g, '/').replace(/^\.\//, '');
  return /(^|\/)\.claude(\/|$)/i.test(f) || /^\.github\/workflows\//i.test(f) || /(^|\/)CLAUDE(\.local)?\.md$/i.test(f);
};

export const lanesIntersect = (a = [], b = []) => a.some((l) => b.includes(l));
export const conflicts = (a, b) => lanesIntersect(a.lanes, b.lanes) || filesOverlap(a.files, b.files);

/**
 * Where a blocked task continues once it is unblocked (`task unblock`, and the supervisor's own retry after a transient
 * cool-down, issue #62): its integration again when it was accepted, its review when it was reviewed, the finished
 * build's push when only that failed, a rework in its worktree, or the start. lastBuild is its latest builder step.
 */
export function resumeTarget(t, lastBuild, worktreeExists) {
  const from = t.blocked_from;
  if (['INTEGRATING', 'ACCEPTED'].includes(from) && t.accepted_sha) return 'ACCEPTED';
  if (from === 'REVIEWING' && t.reviewed_sha) return 'REVIEWING';
  if (from === 'BUILDING' && lastBuild?.status === 'succeeded' && lastBuild.result?.status === 'done') return 'BUILDING';
  return worktreeExists ? 'REWORK_REQUIRED' : 'PENDING';
}

const CHECK_FAILED = ['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'];
const CHECK_PASSED = ['SUCCESS', 'NEUTRAL', 'SKIPPED'];

/**
 * The verdict of a pull request's required checks from gh's `statusCheckRollup` (issue #311): CheckRun items carry
 * `name`, `status` and `conclusion`, StatusContext items `context` and `state`. Any failed item fails it (a failure wins
 * over a pending check); it passes only when the list is non-empty and every item finished well; anything else (queued,
 * in progress, PENDING, EXPECTED, CANCELLED, no checks yet) is pending. Pure.
 */
export function checksVerdict(rollup) {
  const items = Array.isArray(rollup) ? rollup.filter((c) => c && typeof c === 'object') : [];
  const outcome = (c) => String(c.conclusion || c.state || '').toUpperCase();
  const failed = items.filter((c) => CHECK_FAILED.includes(outcome(c))).map((c) => String(c.name ?? c.context ?? ''));
  if (failed.length) return { state: 'fail', failed };
  const done = (c) => (c.state !== undefined && c.conclusion === undefined) || String(c.status || '').toUpperCase() === 'COMPLETED';
  const pass = items.length > 0 && items.every((c) => done(c) && CHECK_PASSED.includes(outcome(c)));
  return { state: pass ? 'pass' : 'pending', failed: [] };
}
