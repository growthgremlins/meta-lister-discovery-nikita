#!/usr/bin/env node
// Test and drill fixture (#311): puts tasks straight into a supervisor state dir, the way `task add --file` did before
// the queue came from GitHub issues. Usage: node seed-runner-tasks.mjs <stateDir> <json file> [--gh-state <file>] (one
// task object or an array). The old rules hold: normalizeNewTask per item, a duplicate id is an error, checkDeps over the
// existing and the new tasks; then insertTask for each item in one transaction. Prints `seeded <id> ...`; a rule
// failure: stderr, exit 2.
// --gh-state <file>: each task is also backed by a runner issue in that fake gh state file (test/fixtures/devflow/
// fake-gh.mjs; created when missing, its other keys kept), the way the supervisor test's seedTasks does it: issue t.issue
// or the next free number from 1000 in that file; title t.title or the id; brief, files, acceptance and verification get
// defaults when missing; a dep on a task id (of this call or already in the state dir) becomes "#<its issue>"; kind,
// priority, lanes, allow-web and max-attempts go into a Runner section when not the defaults. The issue is open, labelled
// runner by a queuer (a `labeled` event by founder-a-gh), author founder, and its body reproduces the row exactly, so
// the queue import finds nothing to update. The rows are seeded with the same values and `issue`.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LIB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '.claude', 'supervisor', 'lib');
const { openStore } = await import(pathToFileURL(path.join(LIB, 'db.mjs')).href);
const { checkDeps, insertTask, normalizeNewTask } = await import(pathToFileURL(path.join(LIB, 'tasks.mjs')).href);
const { UserError } = await import(pathToFileURL(path.join(LIB, 'util.mjs')).href);

const USAGE = 'usage: node seed-runner-tasks.mjs <stateDir> <json file> [--gh-state <file>]\n';
const [stateDir, file, ...rest] = process.argv.slice(2);
const ghOk = rest.length === 0 || (rest.length === 2 && rest[0] === '--gh-state' && rest[1]);
const ghState = ghOk && rest.length ? path.resolve(rest[1]) : null;
if (!stateDir || !file || !ghOk) {
  process.stderr.write(USAGE);
  process.exit(2);
}

/**
 * The rows and the runner issues for `list` (raw task objects), as the supervisor test's seedTasks builds them.
 * `gh`: the fake gh state; `existing`: the tasks already in the state dir.
 */
function issueBacked(list, gh, existing) {
  const known = Object.keys(gh.issues ?? {}).map(Number);
  let next = Math.max(1000, ...known.map((n) => n + 1));
  const issueOf = new Map();
  for (const t of list) {
    const n = typeof t.issue === 'number' ? t.issue : next;
    next = Math.max(next, n + 1);
    issueOf.set(String(t.id), n);
  }
  const issueDep = (d) => {
    if (/^#\d+$/.test(d)) return d;
    const n = issueOf.get(d) ?? existing.find((e) => e.id === d)?.issue;
    return n != null ? `#${n}` : d; // unknown: kept, so checkDeps still refuses it
  };
  const nonEmpty = (v, dflt) => (Array.isArray(v) && v.length ? v : dflt);
  const issues = [];
  const rows = list.map((t) => {
    const id = String(t.id);
    const n = issueOf.get(id);
    const title = String(t.title ?? id);
    const brief = String(t.brief || `Do task ${id}.`);
    const files = nonEmpty(t.files, [`src/${id}/**`]);
    const acceptance = nonEmpty(t.acceptance, ['it works']);
    const verification = nonEmpty(t.verification, ['npm run typecheck']);
    const deps = (t.deps ?? []).map(issueDep);
    const lanes = t.lanes ?? [];
    const allowWeb = t.allowWeb ?? t.allow_web;
    const maxAttempts = t.maxAttempts ?? t.max_attempts;
    const runner = [
      ...(t.kind != null && t.kind !== 'task' ? [`kind: ${t.kind}`] : []),
      ...(t.priority != null && t.priority !== 50 ? [`priority: ${t.priority}`] : []),
      ...(lanes.length ? [`lanes: ${lanes.join(', ')}`] : []),
      ...(allowWeb ? ['allow-web: yes'] : []),
      ...(maxAttempts != null && maxAttempts !== 3 ? [`max-attempts: ${maxAttempts}`] : []),
    ];
    const body = ['### Objective', '', brief, '', '### Scope', '', `paths: ${files.join(', ')}`, '',
      '### Acceptance criteria', '', ...acceptance.map((a) => `- ${a}`), '', '### Verification commands', '', ...verification.map((v) => `- ${v}`),
      ...(deps.length ? ['', '### Dependencies', '', deps.join(', ')] : []), ...(runner.length ? ['', '### Runner', '', ...runner] : [])].join('\n');
    issues.push({ n, title, body });
    return { ...t, id, title, brief, files, acceptance, verification, deps, issue: n };
  });
  return { rows, issues };
}

let store;
try {
  const input = JSON.parse(readFileSync(file, 'utf8'));
  let list = Array.isArray(input) ? input : [input];
  store = openStore(path.resolve(stateDir));
  const gh = ghState ? (existsSync(ghState) ? JSON.parse(readFileSync(ghState, 'utf8')) : {}) : null;
  let issues = [];
  if (gh) ({ rows: list, issues } = issueBacked(list, gh, store.tasks()));
  const items = list.map(normalizeNewTask);
  store.tx(() => {
    const existing = store.tasks();
    const seen = new Set(existing.map((e) => e.id));
    for (const t of items) {
      if (seen.has(t.id)) throw new UserError(`Task ${t.id} already exists.`);
      seen.add(t.id);
    }
    checkDeps([...existing, ...items]);
    for (const t of items) insertTask(store, t, { source: 'seed' });
  });
  if (gh) {
    gh.issues ??= {};
    const at = new Date().toISOString();
    for (const i of issues) {
      gh.issues[String(i.n)] = { number: i.n, title: i.title, body: i.body, state: 'OPEN', author: 'founder', labels: ['runner'], assignees: [],
        events: [{ event: 'labeled', label: { name: 'runner' }, actor: { login: 'founder-a-gh' }, created_at: at }] };
    }
    writeFileSync(ghState, JSON.stringify(gh));
  }
  process.stdout.write(`seeded ${items.map((t) => t.id).join(' ')}\n`);
} catch (err) {
  process.stderr.write(`${err instanceof UserError || err instanceof SyntaxError ? err.message : err?.stack ?? err}\n`);
  process.exitCode = 2;
} finally {
  store?.close();
}
