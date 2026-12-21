#!/usr/bin/env node
// A stand-in for the GitHub CLI in the devflow tests (no network). scripts/dev/task.mjs runs it when DEVFLOW_FAKE_GH
// names this file. DEVFLOW_FAKE_GH_DATA names a JSON file of fixed answers (read only):
//   { login, prs: [<GraphQL PR nodes>], issues: [...], labels: [names], prFiles: { "<n>": [[path, status]] },
//     issue: {...}, comments: [...], prList: [...], prView: { "<n>": {...} }, prComments: [...], newIssue: 99, newPr: 100 }
// Every call is appended to DEVFLOW_FAKE_GH_LOG as one JSON line { args, body } (body = what --body-file - or
// --input - received on stdin, or the contents of the file a --body-file <path> names), so a test can see exactly what
// would have been sent to GitHub.
// DEVFLOW_FAKE_GH_LOGIN is the signed-in login of this process (api user, auth status, @me, comment authors); it
// defaults to the data's login, then "tester". Two processes with different logins act as two people.
//
// Stateful mode: DEVFLOW_FAKE_GH_STATE=<file.json> keeps one mutable GitHub shared by every process that names the same
// file. Each call takes <file>.lock (an exclusive create, retried), reads the state, changes it and writes it back, so
// concurrent processes see one order. The state:
//   { nextComment, nextPr, nextIssue,
//     issues: { "<n>": { number, title, body, state, author, labels: [names], assignees: [logins], events: [...] } },
//     comments: [{ id, issue, user, body, created_at, updated_at }],     ids only increase, like GitHub's
//     prs: [{ number, title, body, headRefName, baseRefName, isDraft, state, author, labels, comments, files, ci, lastPush,
//             oid, mergedAt, mergeCommit, mergeable, checks }],
//     barrier: { "<n>": { logins, at } },
//     fail: { "<cmd> <sub>": { fail: n, message } | [{ fail: n, message }, ...] } }
// fail injects errors: the next n calls of that command and subcommand (the first two arguments, for example
// "pr create" or "pr comment") print message to stderr and exit 1, like GitHub answering 502 or refusing the token. A list
// of rules is spent in order: [{fail: 1, message: "502"}, {fail: 9, message: "401"}] answers 502 once, then 401. A seeded
// PR may leave out labels, comments and files (they read as empty).
// A PR as gh pr view / pr list report it also carries: headRefOid (the PR's oid when set; else, when
// DEVFLOW_FAKE_GH_REMOTE names a bare repo, what refs/heads/<headRefName> points at there; else null), mergeable (the
// PR's, or MERGEABLE), mergeCommit ({ oid: <the PR's mergeCommit sha> } or null) and statusCheckRollup (the PR's checks
// array as given, for example [{ __typename: 'CheckRun', name, status, conclusion }, { __typename: 'StatusContext',
// context, state }]; without checks, one CheckRun named result from ci when ci is set, else empty).
// A test may seed or inspect the file directly. An issue the state does not know yet starts from the data's `issue`
// (when its number matches) or a default open one. Fixed answers in the data still win where both exist (data.prs,
// data.prList, data.prView, data.comments, data.issues are merged in), so the stateless tests keep their meaning.
// DEVFLOW_FAKE_GH_BARRIER=<k>: each login's first read of an issue's comments waits (up to 20 s) until k logins have
// read them, and answers with the comments as they stood then. Two claimants both pass their pre-check before either
// posts a claim (the race test).
// DEVFLOW_FAKE_GH_CLAIM_DELAY_MS=<ms>: a posted issue comment whose body contains devflow:claim waits ms before it is
// stored, so it gets the later comment id; release markers and other comments are not held. Set on one claimant only,
// it makes the other one win the race (the race tests force each winner with it).
import { spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';

// Written synchronously before the exit: on Linux a pipe write through process.stdout is asynchronous, and
// process.exit right after it cut a long answer short (a 500-issue list ended mid-string in CI).
const writeAll = (fd, s) => {
  const b = Buffer.from(s, 'utf8');
  for (let off = 0; off < b.length;) {
    try { off += writeSync(fd, b, off); } catch (err) { if (err?.code !== 'EAGAIN') throw err; } // a full non-blocking pipe: retry
  }
};
const args = process.argv.slice(2);
const stdinAfter = (flag) => { const i = args.indexOf(flag); return i >= 0 && args[i + 1] === '-'; };
const stdin = stdinAfter('--body-file') || stdinAfter('--input') ? readFileSync(0, 'utf8') : undefined;
const bodyFile = args.includes('--body-file') && !stdinAfter('--body-file') ? args[args.indexOf('--body-file') + 1] : undefined;
const fileBody = bodyFile == null ? undefined : (() => { try { return readFileSync(bodyFile, 'utf8'); } catch { return null; } })();
const body = stdinAfter('--body-file') ? stdin : fileBody ?? undefined;
if (process.env.DEVFLOW_FAKE_GH_LOG) appendFileSync(process.env.DEVFLOW_FAKE_GH_LOG, `${JSON.stringify({ args, body: stdin ?? body })}\n`);
if (fileBody === null) { writeAll(2, `open ${bodyFile}: no such file or directory\n`); process.exit(1); }
const data = process.env.DEVFLOW_FAKE_GH_DATA ? JSON.parse(readFileSync(process.env.DEVFLOW_FAKE_GH_DATA, 'utf8')) : {};
const login = process.env.DEVFLOW_FAKE_GH_LOGIN || data.login || 'tester';
const out = (v) => { writeAll(1, typeof v === 'string' ? `${v}\n` : `${JSON.stringify(v)}\n`); process.exit(0); };
const fail = (msg) => { writeAll(2, `${msg}\n`); process.exit(1); };
const has = (...words) => words.every((w, i) => args[i] === w);
const valuesOf = (flag) => args.flatMap((a, i) => (a === flag && i + 1 < args.length ? [args[i + 1]] : []));
const valueOf = (flag) => valuesOf(flag).pop();
const me = (who) => (who === '@me' ? login : who);

if (process.env.DEVFLOW_FAKE_GH_STATE) stateful(process.env.DEVFLOW_FAKE_GH_STATE);

if (has('--version')) out('gh version 0.0.0-fake');
if (has('auth', 'status')) out(`github.com\n  Logged in to github.com account ${login} (fake)`);
if (has('api', 'user')) out(login);
if (has('api', 'graphql')) out({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: data.prs ?? [] } } } });
if (args[0] === 'api' && /\/pulls\/(\d+)\/files$/.test(args[1] ?? '')) {
  const n = /\/pulls\/(\d+)\/files$/.exec(args[1])[1];
  out((data.prFiles?.[n] ?? []).map(([p, s]) => `${p}\t${s}`).join('\n'));
}
if (has('issue', 'list')) out(data.issues ?? []);
if (has('issue', 'view')) out(args.join(' ').includes('comments') ? { comments: data.comments ?? [] }
  : data.issue ?? { number: Number(args[2]), title: 'A task', state: 'OPEN', assignees: [], labels: [], url: 'u' });
if (has('issue', 'create')) out(`https://github.com/o/r/issues/${data.newIssue ?? 99}`);
if (has('issue', 'edit') || has('issue', 'comment') || has('pr', 'comment') || has('pr', 'ready') || has('pr', 'edit')) out('');
if (has('pr', 'create')) out(`https://github.com/o/r/pull/${data.newPr ?? 100}`);
if (has('pr', 'view') && args.includes('comments')) out({ comments: data.prComments ?? [] });
if (has('pr', 'view')) { const v = data.prView?.[args[2]]; if (v) out(v); fail(`no pull requests found for ${args[2]}`); }
if (has('pr', 'list')) out(data.prList ?? []);
if (has('label', 'list')) out((data.labels ?? []).map((name) => ({ name })));
fail(`fake gh: no answer for: ${args.join(' ')}`);

// ---- stateful mode ---------------------------------------------------------------------------------
function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

/** Runs fn(state) under the lock and writes the state back when fn changed it. */
function withState(file, fn) {
  const lock = `${file}.lock`;
  const t0 = Date.now();
  for (;;) {
    try { closeSync(openSync(lock, 'wx')); break; } catch (e) {
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > 15_000) unlinkSync(lock); } catch { /* another process took or freed it */ }
      if (Date.now() - t0 > 30_000) fail(`fake gh: timed out waiting for ${lock}`);
      sleep(3 + Math.floor(Math.random() * 15));
    }
  }
  try {
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const s = text.trim() ? JSON.parse(text) : {};
    s.nextComment ??= 1001; s.nextPr ??= data.newPr ?? 100; s.nextIssue ??= data.newIssue ?? 99;
    s.issues ??= {}; s.comments ??= []; s.prs ??= []; s.barrier ??= {};
    const before = JSON.stringify(s);
    const r = fn(s);
    const after = JSON.stringify(s, null, 1);
    if (after.replace(/\s+/g, '') !== before.replace(/\s+/g, '')) writeFileSync(file, after);
    return r;
  } finally {
    try { unlinkSync(lock); } catch { /* already gone */ }
  }
}

function stateful(file) {
  const now = () => new Date().toISOString();
  const slug = valueOf('-R') ?? 'o/r';
  const nameOf = (l) => (typeof l === 'string' ? l : l?.name);
  const loginOf = (a) => (typeof a === 'string' ? a : a?.login);
  const issueOf = (s, n) => {
    const key = String(Number(n));
    if (!s.issues[key]) {
      const d = data.issue && (data.issue.number == null || Number(data.issue.number) === Number(n)) ? data.issue : {};
      s.issues[key] = { number: Number(n), title: d.title ?? 'A task', body: d.body ?? '', state: String(d.state ?? 'OPEN').toUpperCase(),
        author: loginOf(d.author) ?? 'founder', labels: (d.labels ?? []).map(nameOf), assignees: (d.assignees ?? []).map(loginOf), events: [], updatedAt: now() };
    }
    return s.issues[key];
  };
  const restComment = (c) => ({ id: c.id, user: { login: c.user }, body: c.body, created_at: c.created_at, updated_at: c.updated_at,
    html_url: `https://github.com/${slug}/issues/${c.issue}#issuecomment-${c.id}` });
  const cliIssue = (i) => ({ number: i.number, title: i.title, body: i.body, state: i.state, author: { login: i.author },
    assignees: i.assignees.map((a) => ({ login: a })), labels: i.labels.map((name) => ({ name })), url: `https://github.com/${slug}/issues/${i.number}`, updatedAt: i.updatedAt });
  const prUrl = (p) => `https://github.com/${slug}/pull/${p.number}`;
  const findPr = (s, ref) => s.prs.find((p) => String(p.number) === String(ref) || p.headRefName === ref);
  /** The PR's head sha: its own oid, else the branch tip in the bare repo DEVFLOW_FAKE_GH_REMOTE names, else null. */
  const headOid = (p) => {
    if (p.oid) return p.oid;
    const remote = process.env.DEVFLOW_FAKE_GH_REMOTE;
    if (!remote || !p.headRefName) return null;
    const r = spawnSync('git', ['--git-dir', remote, 'rev-parse', '--verify', '--quiet', `refs/heads/${p.headRefName}`], { encoding: 'utf8' });
    return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  };
  const cliPr = (p) => ({ number: p.number, title: p.title, url: prUrl(p), state: p.state, isDraft: p.isDraft, body: p.body, headRefName: p.headRefName,
    baseRefName: p.baseRefName, author: { login: p.author }, labels: (p.labels ?? []).map((name) => ({ name })), comments: p.comments ?? [], mergedAt: p.mergedAt ?? null,
    updatedAt: p.updatedAt, headRefOid: headOid(p), mergeable: p.mergeable ?? 'MERGEABLE', mergeCommit: p.mergeCommit ? { oid: p.mergeCommit } : null,
    statusCheckRollup: Array.isArray(p.checks) ? p.checks : p.ci ? [{ __typename: 'CheckRun', name: 'result', conclusion: p.ci, status: 'COMPLETED' }] : [] });
  const nodeOf = (p) => ({ number: p.number, title: p.title, url: prUrl(p), isDraft: p.isDraft, headRefName: p.headRefName, baseRefName: p.baseRefName,
    updatedAt: p.updatedAt, body: p.body, author: { login: p.author }, labels: { nodes: (p.labels ?? []).map((name) => ({ name })) },
    commits: { nodes: [{ commit: { oid: p.oid ?? '0000000', committedDate: p.lastPush ?? p.updatedAt, statusCheckRollup: { state: p.ci ?? 'SUCCESS' } } }] },
    files: { totalCount: (p.files ?? []).length, nodes: (p.files ?? []).map(([path, changeType]) => ({ path, changeType })) } });
  const event = (i, ev, extra) => i.events.push({ event: ev, actor: { login }, created_at: now(), ...extra });
  const editLabels = (labels, onAdd, onRemove) => {
    for (const l of valuesOf('--add-label')) if (!labels.includes(l)) { labels.push(l); onAdd?.(l); }
    for (const l of valuesOf('--remove-label')) { const k = labels.indexOf(l); if (k >= 0) { labels.splice(k, 1); onRemove?.(l); } }
  };
  const rest = (p) => new RegExp(`^repos/[^/]+/[^/]+/${p}$`);
  const api = args[0] === 'api' ? args.filter((a, i) => !(['-X', '--method'].includes(args[i - 1]) || ['-X', '--method'].includes(a)))[1] ?? '' : '';
  const method = (valueOf('-X') ?? valueOf('--method') ?? 'GET').toUpperCase();
  const jq = valueOf('--jq');

  // Injected failures (state.fail), spent under the lock so concurrent calls count each rule once.
  const failing = withState(file, (s) => {
    const rule = [s.fail?.[`${args[0]} ${args[1]}`] ?? []].flat().find((r) => r?.fail > 0);
    if (!rule) return undefined;
    rule.fail -= 1;
    return String(rule.message);
  });
  if (failing !== undefined) fail(failing);

  if (has('api', 'user')) out(jq ? login : { login });

  // Issue comments: list (with the claim code's --jq projection or as REST JSON), post, edit.
  let m;
  if ((m = rest('issues/(\\d+)/comments').exec(api)) && method === 'GET') {
    const n = Number(m[1]);
    const k = Number(process.env.DEVFLOW_FAKE_GH_BARRIER) || 0;
    let below = Infinity; // a barriered read answers with the comments as they were when the barrier filled
    if (k > 0 && withState(file, (s) => {
      const b = (s.barrier[n] ??= { logins: [], at: null });
      if (b.logins.includes(login)) return false;
      b.logins.push(login);
      if (b.logins.length >= k) b.at ??= s.nextComment;
      return true;
    })) {
      const t0 = Date.now();
      while (Date.now() - t0 < 20_000 && (below = withState(file, (s) => s.barrier[n].at) ?? Infinity) === Infinity) sleep(20);
    }
    const list = withState(file, (s) => { issueOf(s, n); return s.comments.filter((c) => c.issue === n && c.id < below).sort((a, b) => a.id - b.id); });
    if (!jq) out(list.map(restComment));
    if (!/^\.\[\] \| \{id, author: \.user\.login, body, createdAt: \.created_at, updatedAt: \.updated_at\}$/.test(jq)) fail(`fake gh: unsupported --jq for comments: ${jq}`);
    out(list.map((c) => JSON.stringify({ id: c.id, author: c.user, body: c.body, createdAt: c.created_at, updatedAt: c.updated_at })).join('\n'));
  }
  if ((m = rest('issues/(\\d+)/comments').exec(api)) && method === 'POST') {
    const text = JSON.parse(stdin || '{}').body ?? '';
    const hold = Number(process.env.DEVFLOW_FAKE_GH_CLAIM_DELAY_MS) || 0;
    if (hold > 0 && text.includes('devflow:claim')) sleep(hold);
    out(restComment(withState(file, (s) => {
      const i = issueOf(s, m[1]);
      const c = { id: s.nextComment++, issue: i.number, user: login, body: text, created_at: now(), updated_at: now() };
      s.comments.push(c);
      i.updatedAt = c.created_at;
      return c;
    })));
  }
  if ((m = rest('issues/comments/(\\d+)').exec(api)) && method === 'PATCH') {
    const text = JSON.parse(stdin || '{}').body ?? '';
    const c = withState(file, (s) => {
      const x = s.comments.find((y) => y.id === Number(m[1]));
      if (!x) return null;
      if (x.user !== login) return { forbidden: x.user };
      x.body = text; x.updated_at = now();
      return x;
    });
    if (!c) fail(`gh: Not Found (HTTP 404) comment ${m[1]}`);
    if (c.forbidden) fail(`gh: Must have admin rights to Repository. (HTTP 403): comment ${m[1]} belongs to ${c.forbidden}`);
    out(restComment(c));
  }
  if ((m = rest('issues/(\\d+)/events').exec(api)) && method === 'GET') {
    const events = withState(file, (s) => issueOf(s, m[1]).events);
    if (!jq) out(events);
    const lm = /^\.\[\] \| select\(\.event == "labeled" and \.label\.name == ("(?:[^"\\]|\\.)*")\) \| \.actor\.login$/.exec(jq);
    if (!lm) fail(`fake gh: unsupported --jq for events: ${jq}`);
    const name = JSON.parse(lm[1]);
    out(events.filter((e) => e.event === 'labeled' && e.label?.name === name).map((e) => e.actor.login).join('\n'));
  }
  if ((m = rest('issues/(\\d+)').exec(api)) && method === 'GET') {
    const i = withState(file, (s) => issueOf(s, m[1]));
    out({ number: i.number, title: i.title, body: i.body, state: i.state.toLowerCase(), user: { login: i.author }, labels: i.labels.map((name) => ({ name })),
      assignees: i.assignees.map((a) => ({ login: a })), html_url: `https://github.com/${slug}/issues/${i.number}`, updated_at: i.updatedAt });
  }

  // Issues through the CLI.
  if (has('issue', 'view')) {
    const i = withState(file, (s) => ({ ...issueOf(s, args[2]), comments: s.comments.filter((c) => c.issue === Number(args[2])) }));
    if (valueOf('--json')?.split(',').includes('comments')) {
      out({ comments: [...(data.comments ?? []), ...i.comments.map((c) => ({ author: { login: c.user }, body: c.body, createdAt: c.created_at }))] });
    }
    out(cliIssue(i));
  }
  if (has('issue', 'edit')) {
    withState(file, (s) => {
      const i = issueOf(s, args[2]);
      for (const a of valuesOf('--add-assignee').map(me)) if (!i.assignees.includes(a)) { i.assignees.push(a); event(i, 'assigned', { assignee: { login: a } }); }
      for (const a of valuesOf('--remove-assignee').map(me)) {
        const k = i.assignees.indexOf(a);
        if (k >= 0) { i.assignees.splice(k, 1); event(i, 'unassigned', { assignee: { login: a } }); }
      }
      editLabels(i.labels, (l) => event(i, 'labeled', { label: { name: l } }), (l) => event(i, 'unlabeled', { label: { name: l } }));
      i.updatedAt = now();
    });
    out(`https://github.com/${slug}/issues/${Number(args[2])}`);
  }
  if (has('issue', 'comment')) {
    const c = withState(file, (s) => {
      const i = issueOf(s, args[2]);
      const x = { id: s.nextComment++, issue: i.number, user: login, body: body ?? valueOf('--body') ?? '', created_at: now(), updated_at: now() };
      s.comments.push(x);
      return x;
    });
    out(restComment(c).html_url);
  }
  if (has('issue', 'create')) {
    const n = withState(file, (s) => {
      const k = s.nextIssue++;
      s.issues[String(k)] = { number: k, title: valueOf('--title') ?? '', body: body ?? valueOf('--body') ?? '', state: 'OPEN', author: login,
        labels: [], assignees: [], events: [], updatedAt: now() };
      editLabels(s.issues[String(k)].labels);
      for (const l of valuesOf('--label')) if (!s.issues[String(k)].labels.includes(l)) s.issues[String(k)].labels.push(l);
      return k;
    });
    out(`https://github.com/${slug}/issues/${n}`);
  }
  if (has('issue', 'close') || has('issue', 'reopen')) {
    withState(file, (s) => { issueOf(s, args[2]).state = args[1] === 'close' ? 'CLOSED' : 'OPEN'; });
    out('');
  }
  if (has('issue', 'list')) {
    const want = valuesOf('--label');
    const st = (valueOf('--state') ?? 'open').toUpperCase();
    const mine = withState(file, (s) => Object.values(s.issues)).filter((i) => (st === 'ALL' || i.state === st) && want.every((l) => i.labels.includes(l)));
    const fixed = data.issues ?? [];
    out([...fixed, ...mine.filter((i) => !fixed.some((f) => f.number === i.number)).map(cliIssue)]);
  }

  // Pull requests.
  if (has('api', 'graphql')) {
    const fixed = data.prs ?? [];
    const mine = withState(file, (s) => s.prs.filter((p) => p.state === 'OPEN')).filter((p) => !fixed.some((f) => f.number === p.number)).map(nodeOf);
    out({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [...fixed, ...mine] } } } });
  }
  if (has('pr', 'create')) {
    const p = withState(file, (s) => {
      const head = valueOf('--head');
      if (s.prs.some((x) => x.state === 'OPEN' && x.headRefName === head)) return { exists: head };
      const x = { number: s.nextPr++, title: valueOf('--title') ?? '', body: body ?? valueOf('--body') ?? '', headRefName: head, baseRefName: valueOf('--base') ?? 'main',
        isDraft: args.includes('--draft'), state: 'OPEN', author: login, labels: [...new Set(valuesOf('--label'))], comments: [], files: [], ci: 'SUCCESS',
        createdAt: now(), updatedAt: now(), lastPush: now() };
      s.prs.push(x);
      return x;
    });
    if (p.exists) fail(`a pull request for branch "${p.exists}" into branch "main" already exists`);
    out(prUrl(p));
  }
  if (has('pr', 'view')) {
    const v = data.prView?.[args[2]];
    const p = withState(file, (s) => findPr(s, args[2]));
    if (args.includes('comments')) out({ comments: [...(data.prComments ?? []), ...(p?.comments ?? [])] });
    if (v) out(v);
    if (p) out(cliPr(p));
    fail(`no pull requests found for ${args[2]}`);
  }
  if (has('pr', 'list')) {
    if (data.prList) out(data.prList);
    const head = valueOf('--head');
    const st = (valueOf('--state') ?? 'open').toUpperCase();
    out(withState(file, (s) => s.prs).filter((p) => (st === 'ALL' || p.state === st) && (!head || p.headRefName === head)).map(cliPr));
  }
  if (has('pr', 'ready') || has('pr', 'edit') || has('pr', 'comment') || has('pr', 'close')) {
    withState(file, (s) => {
      const p = findPr(s, args[2]);
      if (!p) return; // a PR from the fixed data: nothing to change
      if (args[1] === 'ready') p.isDraft = args.includes('--undo');
      if (args[1] === 'close') p.state = 'CLOSED';
      if (args[1] === 'comment') (p.comments ??= []).push({ author: { login }, body: body ?? valueOf('--body') ?? '', createdAt: now() });
      if (args[1] === 'edit') {
        if (body != null) p.body = body;
        if (valueOf('--title')) p.title = valueOf('--title');
        editLabels(p.labels ??= []);
      }
      p.updatedAt = now();
    });
    out('');
  }
}
