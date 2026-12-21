#!/usr/bin/env node
// The task lifecycle across computers, coordinated only through GitHub (CONTRIBUTING.md).
//   node scripts/dev/task.mjs <command> [options]        (help: node scripts/dev/task.mjs help)
// Zero dependencies: Node built-ins, plus git and gh run without a shell. The base branch comes from
// .github/devflow.json ({"base":"main"}); DREIDAS_BASE overrides it (consolidation testing).
// Test hooks: DEVFLOW_FAKE_GH=<script.mjs> runs that script with node instead of gh; DEVFLOW_REPO=<owner/name> names the
// GitHub repo when origin is not a GitHub URL; DEVFLOW_CLAIM_SETTLE_MS shortens the claim's settle wait (default 3000);
// DEVFLOW_NOW (ISO time or ms) is "now" for claim idle times.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as L from './devflow-lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HELP = `node scripts/dev/task.mjs <command>

  doctor                         check Node, git, gh sign-in, origin, git hooks, base branch, labels
  start <issue#> | --title "..." claim an issue: overlap check, claim marker (race-safe), assign + label, branch +
                                 worktree, spec commit, draft PR
        [--slug s] [--subsystems a,b] [--paths "a/**,b"] [--interfaces x] [--migrations 0047_x.ts]
        [--body "..."] [--label rehearsal] [--force (founder override of a blocking overlap)]
        [--takeover (a claim with no activity for 72 h: a new claim that supersedes it, on its branch and PR)]
        [--takeover after "release N --to <you>" (a handover): continue on the owner's branch and PR]
  release <issue#> [--reason "..."] [--to <login>]
                                 release your live claim on an issue (marker, your assignment, the label);
                                 --to hands the task over to that founder (assigned to them, label kept)
  status [--brief]               all active work: open PRs (author, branch, last push, scope, CI), claims without a PR;
                                 each line is tagged [yours] or [THEIRS: <login>]
  owner-check [branch]           whose branch it is: exit 0 yours or no owner, 3 another founder's (the pre-push hook)
  overlap [--pr N]               compare changed files and Scope with every other open PR (exit 0 clear, 1 warn, 2 block)
  checkpoint [summary]           commit everything as "wip(#N): checkpoint — <summary>" and push (refuses secrets)
  sync                           fetch and merge origin/<base> into this branch (no rebase), report conflicts
  stale [--hours 24] [--comment] claims and PRs with no push for N hours; in-progress issues with no PR after 2 h
  recover <issue#|pr#|branch>    fetch the branch, create its worktree, print the PR body, last commits, next steps
                                 (READ-ONLY when the work is another founder's; stops on a merged or closed PR)
  finish [--tests "a b"]         sync, overlap, check-repo, typecheck + targeted tests, mark the PR ready for review
  cleanup [--dry-run]            remove local worktrees whose PR is merged or closed, when they are clean

Whose work: a branch is another founder's when they hold the issue's claim, are its in-progress assignee, or opened its
PR. checkpoint and finish refuse it; pass --owner-ok "<the owner's words>" only when the owner said you may write there
(posted on the PR).

Base branch: ${'.github/devflow.json'} ("base"), overridden by DREIDAS_BASE.`;

// ---- processes -----------------------------------------------------------------------------------
function sh(cmd, args, { cwd, input, timeout = 120_000, env } = {}) {
  const r = spawnSync(cmd, args, { cwd, input, encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 256 * 1024 * 1024,
    env: env ? { ...process.env, ...env } : undefined });
  return {
    code: r.error ? -1 : r.status,
    out: (r.stdout ?? '').replace(/\s+$/, ''),
    err: ((r.stderr ?? '').trim() || (r.error ? String(r.error.message) : '')),
    missing: r.error?.code === 'ENOENT',
  };
}
const git = (args, opts) => sh('git', args, opts);
function gitOk(args, opts) {
  const r = git(args, opts);
  if (r.code !== 0) throw new Fail(`git ${args.join(' ')} failed: ${r.err || r.out}`);
  return r.out;
}
function gh(args, opts = {}) {
  const fake = process.env.DEVFLOW_FAKE_GH;
  return fake ? sh(process.execPath, [fake, ...args], opts) : sh('gh', args, opts);
}
function ghOk(args, opts) {
  const r = gh(args, opts);
  if (r.code !== 0) throw new Fail(`gh ${args.slice(0, 3).join(' ')} failed: ${r.missing ? 'gh is not installed' : r.err || r.out}`);
  return r.out;
}
const ghJson = (args, opts) => JSON.parse(ghOk(args, opts) || 'null');
/** The gh runner the shared GitHub code in devflow-lib.mjs takes. */
const ghRun = (args, opts = {}) => gh(args, opts);
const nowMs = () => { const v = process.env.DEVFLOW_NOW; return v ? (/^\d+$/.test(v) ? Number(v) : Date.parse(v)) : Date.now(); };
const settleMs = () => { const v = Number(process.env.DEVFLOW_CLAIM_SETTLE_MS); return Number.isFinite(v) && v >= 0 ? v : 3000; };
const sleepSync = (ms) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
function runGh(fn) {
  try { return fn(); } catch (e) { if (e instanceof L.GhError) throw new Fail(e.message); throw e; }
}

class Fail extends Error { constructor(msg, code = 1) { super(msg); this.code = code; } }
const say = (s = '') => process.stdout.write(`${s}\n`);

// ---- whose work (#352) ---------------------------------------------------------------------------
/** The pushes task.mjs makes itself have already passed the owner guard: the pre-push hook skips them. */
const PUSH_ENV = { env: { DEVFLOW_OWNER_CHECKED: '1' } };
const sameLogin = (a, b) => Boolean(a) && Boolean(b) && String(a).toLowerCase() === String(b).toLowerCase();
function currentLogin() {
  const r = gh(['api', 'user', '--jq', '.login'], { timeout: 30_000 });
  return r.code === 0 ? r.out.trim() : '';
}
/** Whose branch this is, or null when it cannot be told (no GitHub repo, no login, gh down): fail open. */
function ownershipFor(ctx, branch, login) {
  if (!ctx.slug || !login || !branch) return null;
  try { return L.ownershipOf(ghRun, { slug: ctx.slug, branch, login }); } catch { return null; }
}
function handBackSteps(o, login) {
  const n = o.issue ?? 'N';
  return [
    `  - review it and put findings on its PR as a comment for ${o.who}; then pick other work (node scripts/dev/task.mjs status)`,
    `  - ${o.who} hands it over with: node scripts/dev/task.mjs release ${n} --to ${login || '<you>'}`,
    `  - after 72 h with no activity: node scripts/dev/task.mjs start ${n} --takeover`,
    '  - the owner said you may write here: rerun with --owner-ok "<the owner\'s words>" (posted on the PR)',
  ].join('\n');
}
/** checkpoint and finish write to the branch: refuse another founder's branch unless --owner-ok quotes the owner. */
function ownerGuard(ctx, opts, what) {
  const login = currentLogin();
  const o = ownershipFor(ctx, ctx.branch, login);
  if (!o || o.owner !== 'theirs') return;
  const ok = typeof opts['owner-ok'] === 'string' ? opts['owner-ok'].trim() : '';
  if (!ok) {
    throw new Fail(`${ctx.branch} is ${o.who}'s work (${o.by}), not ${login}'s: ${what} refused. Another founder's branch is review only.\n` +
      handBackSteps(o, login));
  }
  const note = `Owner override (#352): ${login} writes to ${o.who}'s branch \`${ctx.branch}\` (task.mjs ${what}).\n\nOwner's words: "${ok}"`;
  const target = o.pr?.number ? String(o.pr.number) : ctx.branch;
  const r = gh(['pr', 'comment', target, '-R', ctx.slug, '--body-file', '-'], { input: note, timeout: 30_000 });
  if (r.code !== 0) say(`[${what}] note: could not post the owner override on the PR: ${r.err || r.out}`);
  say(`[${what}] ${ctx.branch} is ${o.who}'s: continuing on the owner's word (--owner-ok)`);
}

// ---- context -------------------------------------------------------------------------------------
export function repoSlug(url) {
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(String(url ?? ''));
  return m ? `${m[1]}/${m[2]}` : null;
}

export function readBase(top) {
  if (process.env.DREIDAS_BASE) return process.env.DREIDAS_BASE;
  try { return JSON.parse(readFileSync(join(top, '.github', 'devflow.json'), 'utf8')).base || 'main'; } catch { return 'main'; }
}

function context(cwd = process.cwd()) {
  const top = git(['rev-parse', '--show-toplevel'], { cwd });
  if (top.code !== 0) throw new Fail(`not inside a git checkout: ${cwd}`);
  const root = resolve(top.out);
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root }).out;
  const mainRoot = basename(common) === '.git' ? dirname(common) : root;
  const url = git(['remote', 'get-url', 'origin'], { cwd: root }).out;
  return {
    top: root, mainRoot, base: readBase(root), originUrl: url,
    slug: process.env.DEVFLOW_REPO || repoSlug(url),
    branch: git(['branch', '--show-current'], { cwd: root }).out,
  };
}
const needSlug = (ctx) => { if (!ctx.slug) throw new Fail('origin is not a GitHub repository (set DEVFLOW_REPO=<owner/name>)'); return ctx.slug; };

function refuseProtected(ctx, what) {
  if (!ctx.branch) throw new Fail(`${what}: HEAD is detached. Check out your task branch first.`);
  if ([...L.PROTECTED_BRANCHES, ctx.base].includes(ctx.branch)) {
    throw new Fail(`${what} refused on ${ctx.branch}: that branch changes only through pull requests a founder merges. ` +
      'Start a task branch: node scripts/dev/task.mjs start <issue#>');
  }
}

// ---- GitHub reads --------------------------------------------------------------------------------
export const prFromNode = L.prFromNode;
const openPRs = (ctx) => runGh(() => L.openPRs(ghRun, needSlug(ctx)));

const inProgressIssues = (ctx) => ghJson(['issue', 'list', '-R', needSlug(ctx), '--state', 'open', '--label', 'status:in-progress',
  '--limit', '100', '--json', 'number,title,assignees,updatedAt,url'], { timeout: 30_000 }) ?? [];

function basePaths(ctx) {
  const r = git(['ls-tree', '-r', '--name-only', `origin/${ctx.base}`], { cwd: ctx.top });
  return r.code === 0 ? r.out.split('\n').filter(Boolean) : [];
}

function myFiles(ctx) {
  const committed = git(['diff', '--name-status', `origin/${ctx.base}...HEAD`], { cwd: ctx.top });
  if (committed.code !== 0) throw new Fail(`cannot compare with origin/${ctx.base}: ${committed.err} (run git fetch origin)`);
  const dirty = gitOk(['status', '--porcelain', '-uall'], { cwd: ctx.top });
  return L.mergeFileLists(L.filesFromNameStatus(committed.out), L.filesFromPorcelain(dirty));
}

const ago = (iso) => (iso ? `${L.fmtAge(Date.now() - Date.parse(iso))} ago` : '?');
const scopeSummary = (s) => (!s.found ? 'no Scope block' : `${s.subsystems.join(',') || 'tbd'}${s.paths.length ? ` · ${s.paths.slice(0, 2).join(', ')}${s.paths.length > 2 ? ` +${s.paths.length - 2}` : ''}` : ''}${s.migrations.length ? ` · migrations ${s.migrations.join(',')}` : ''}`);

// ---- commands ------------------------------------------------------------------------------------
function doctor() {
  const rows = [];
  const add = (level, what, detail) => rows.push([level, what, detail]);
  const [maj, min] = process.versions.node.split('.').map(Number);
  let top = null;
  const t = git(['rev-parse', '--show-toplevel']);
  if (t.code === 0) top = resolve(t.out);
  let engines = '';
  try { engines = JSON.parse(readFileSync(join(top ?? '.', 'package.json'), 'utf8')).engines?.node ?? ''; } catch { /* no package.json */ }
  const want = /^>=\s*(\d+)\.(\d+)(?:\s+<\s*(\d+))?/.exec(engines);
  const okNode = want ? (maj > +want[1] || (maj === +want[1] && min >= +want[2])) && (!want[3] || maj < +want[3]) : maj >= 22;
  add(okNode ? 'OK' : maj >= 22 ? 'WARN' : 'FAIL', 'node', `${process.versions.node}${engines ? ` (package.json wants ${engines})` : ''}`);
  const gv = git(['--version']);
  add(gv.code === 0 ? 'OK' : 'FAIL', 'git', gv.code === 0 ? gv.out : 'git is not installed');
  if (!top) { add('FAIL', 'repo', 'not inside a git checkout of the repo'); return report(rows); }
  const name = git(['config', 'user.name'], { cwd: top }).out, email = git(['config', 'user.email'], { cwd: top }).out;
  add(name && email ? 'OK' : 'FAIL', 'git identity', name && email ? `${name} <${email}>` : 'set git config --global user.name and user.email');
  const ghv = gh(['--version']);
  if (ghv.code !== 0) add('FAIL', 'gh', 'GitHub CLI not installed: https://cli.github.com');
  else {
    const auth = gh(['auth', 'status'], { timeout: 20_000 });
    const who = /account (\S+)/.exec(`${auth.out}\n${auth.err}`)?.[1];
    add(auth.code === 0 ? 'OK' : 'FAIL', 'gh sign-in', auth.code === 0 ? `signed in${who ? ` as ${who}` : ''}` : 'run: gh auth login');
  }
  const ctx = context(top);
  add(ctx.slug ? 'OK' : 'FAIL', 'origin', ctx.slug ? `${ctx.originUrl} (${ctx.slug})` : `origin is ${ctx.originUrl || 'missing'}; it must be the GitHub repo`);
  add(existsSync(join(top, '.github', 'devflow.json')) ? 'OK' : 'WARN', 'base', `${ctx.base}${process.env.DREIDAS_BASE ? ' (DREIDAS_BASE)' : ' (.github/devflow.json)'}`);
  const hasBase = git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${ctx.base}`], { cwd: top }).code === 0;
  add(hasBase ? 'OK' : 'FAIL', 'base branch', hasBase ? `origin/${ctx.base} present` : `origin/${ctx.base} missing: run git fetch origin`);
  const installer = join(top, '.claude', 'hooks', 'install-git-hooks.mjs');
  if (existsSync(installer)) {
    const c = sh(process.execPath, [installer, '--check'], { cwd: top });
    add(c.code === 0 ? 'OK' : 'FAIL', 'git hooks', c.code === 0 ? 'pre-push hook installed' : `${c.out} — run: node .claude/hooks/install-git-hooks.mjs`);
  } else add('WARN', 'git hooks', 'no .claude/hooks/install-git-hooks.mjs on this branch');
  const ignored = git(['check-ignore', '-q', '.worktrees/x'], { cwd: top }).code === 0;
  add(ignored ? 'OK' : 'WARN', 'worktrees', ignored ? '.worktrees/ is git-ignored' : '.worktrees/ is not in .gitignore');
  if (ghv.code === 0 && ctx.slug) {
    const r = gh(['label', 'list', '-R', ctx.slug, '--limit', '300', '--json', 'name'], { timeout: 20_000 });
    if (r.code === 0) {
      const have = new Set(JSON.parse(r.out).map((l) => l.name));
      const missing = L.LABELS.filter(([n]) => !have.has(n));
      add(missing.length ? 'WARN' : 'OK', 'labels', missing.length ? `missing: ${missing.map(([n]) => n).join(', ')} — create each with gh label create <name> --color <hex> --description <text>` : `all ${L.LABELS.length} devflow labels exist`);
    } else add('WARN', 'labels', `could not list labels: ${r.err}`);
  }
  return report(rows);

  function report(list) {
    for (const [level, what, detail] of list) say(`${level.padEnd(4)} ${what.padEnd(13)} ${detail}`);
    const bad = list.some(([l]) => l === 'FAIL');
    say(bad ? '\ndoctor: fix the FAIL lines above first.' : '\ndoctor: ready.');
    return bad ? 1 : 0;
  }
}

function printOverlap(rep, header) {
  say(header);
  for (const b of rep.blocking) say(`  BLOCKING  ${b}`);
  for (const w of rep.warnings) say(`  WARNING   ${w}`);
  for (const n of rep.notes) say(`  note      ${n}`);
  say(`  result: ${rep.code === 2 ? 'blocking (exit 2)' : rep.code === 1 ? 'warnings (exit 1): coordinate on the other PR' : 'clear'}`);
}

function start(opts) {
  const ctx = context();
  const slug = needSlug(ctx);
  say(`[start] fetching origin (base: ${ctx.base})`);
  gitOk(['fetch', 'origin', '--prune', '--quiet'], { cwd: ctx.top });
  const baseSha = gitOk(['rev-parse', `origin/${ctx.base}`], { cwd: ctx.top });
  let issueNo = opts._[0] ? Number(String(opts._[0]).replace(/^#/, '')) : null;
  if (!issueNo && !opts.title) throw new Fail('start needs an issue number or --title "..."');
  if (!issueNo) {
    const args = ['issue', 'create', '-R', slug, '--title', opts.title, '--body-file', '-'];
    for (const l of opts.label) args.push('--label', l);
    const url = ghOk(args, { input: opts.body || 'Created by `node scripts/dev/task.mjs start`. Objective, acceptance criteria and verification: see the draft PR.' });
    issueNo = Number(/\/issues\/(\d+)/.exec(url)?.[1]);
    if (!issueNo) throw new Fail(`could not read the new issue number from: ${url}`);
    say(`[start] created issue #${issueNo}: ${url}`);
  }
  const issue = ghJson(['issue', 'view', String(issueNo), '-R', slug, '--json', 'number,title,state,assignees,labels,url']);
  if (issue.state !== 'OPEN') throw new Fail(`issue #${issueNo} is ${issue.state}`);
  const login = gh(['api', 'user', '--jq', '.login']).out || '';
  const scope = {
    subsystems: list(opts.subsystems), paths: list(opts.paths), interfaces: list(opts.interfaces), migrations: list(opts.migrations),
  };
  if (!scope.subsystems.length && scope.paths.length) scope.subsystems = [...L.subsystemsFor(scope.paths.map(L.staticPrefix))];
  const branch = L.branchFor(issueNo, opts.slug || L.slugify(issue.title));
  const wt = join(ctx.mainRoot, '.worktrees', L.worktreeNameFor(branch));

  // Overlap and existing claims first: nothing is claimed when the check blocks.
  const prs = openPRs(ctx);
  const rep = L.overlapReport({ issue: issueNo, branch, files: [], scope }, prs, { basePaths: basePaths(ctx) });
  const assignees = (issue.assignees ?? []).map((a) => a.login);
  const claims = runGh(() => L.claimState(L.issueComments(ghRun, slug, issueNo)));
  const theirPr = prs.find((p) => p.issues.includes(issueNo));
  const remote = git(['ls-remote', '--heads', 'origin', `refs/heads/task/${issueNo}-*`], { cwd: ctx.top }).out;
  const remoteBranch = remote ? remote.split(/\s+/)[1].replace(/^refs\/heads\//, '') : null;
  let supersedes = null;
  // A handover (#352): the owner released the claim with --to <login>; that founder continues with start N --takeover.
  const lastRelease = claims.releases.at(-1) ?? null;
  const handover = !claims.winner && opts.takeover && lastRelease?.to && sameLogin(lastRelease.to, login) ? lastRelease : null;
  if (claims.winner) {
    const idle = L.claimIdleMs(claims.winner, { lastPush: theirPr?.lastPush ?? null, now: nowMs() });
    const age = L.fmtAge(idle);
    if (opts.takeover && idle >= 72 * 3600_000) supersedes = claims.winner.id;
    else if (opts.takeover) {
      rep.blocking.push(`issue #${issueNo} is claimed by ${L.describeClaim(claims.winner)}, last activity ${age} ago: a takeover needs 72 hours ` +
        'without activity (CONTRIBUTING.md). Ask on the issue or its PR first (task.mjs stale --comment).');
    } else {
      rep.blocking.push(`issue #${issueNo} is claimed by ${L.describeClaim(claims.winner)}, last activity ${age} ago` +
        (idle >= 72 * 3600_000 ? ': no activity for 72 h, so it may be taken over: task.mjs start ' + issueNo + ' --takeover'
          : idle >= 24 * 3600_000 ? ': stale after 24 h; ask first (task.mjs stale --comment)' : ''));
    }
  } else if (opts.takeover && !handover) {
    rep.blocking.push(lastRelease?.to
      ? `--takeover: issue #${issueNo} was handed over to ${lastRelease.to}, not to ${login || 'you'}: ask ${lastRelease.login || 'its owner'} on the issue`
      : `--takeover: issue #${issueNo} has no live claim marker to take over (start it without --takeover)`);
  }
  const inProgress = (issue.labels ?? []).some((l) => l.name === 'status:in-progress');
  const assignedElsewhere = assignees.length > 0 && !assignees.some((a) => sameLogin(a, login));
  if (!claims.winner && !handover && inProgress && assignedElsewhere) {
    rep.blocking.push(`issue #${issueNo} is labelled status:in-progress and assigned to ${assignees.join(', ')}`);
  } else if (!claims.winner && !handover && assignedElsewhere) {
    rep.warnings.push(`issue #${issueNo} is assigned to ${assignees.join(', ')}: it is theirs unless they hand it over; ask them before you start`);
  }
  if (remote && !supersedes && !handover) rep.blocking.push(`a branch for issue #${issueNo} already exists on origin (${remoteBranch}): use task.mjs recover ${issueNo}`);
  // A takeover continues the claim it supersedes (or was handed): that claim's PR and branch are expected, not a clash.
  if (supersedes || handover) rep.blocking = rep.blocking.filter((b) => !b.startsWith(`issue #${issueNo} is already claimed by `));
  rep.code = rep.blocking.length ? 2 : rep.warnings.length ? 1 : 0;
  printOverlap(rep, `[start] overlap check for #${issueNo} against ${prs.length} open PRs`);
  if (rep.code === 2 && !opts.force) throw new Fail('nothing was claimed. Resolve the blocking item (or a founder reruns with --force).', 2);
  const takeBranch = supersedes || handover ? remoteBranch ?? theirPr?.branch ?? null : null;
  const wtFor = takeBranch ? join(ctx.mainRoot, '.worktrees', L.worktreeNameFor(takeBranch)) : wt;
  if (existsSync(wtFor)) throw new Fail(`${wtFor} already exists: use task.mjs recover ${issueNo}`);

  // The claim: a marker comment; the live marker with the lowest comment id wins (CONTRIBUTING.md). A loser leaves nothing.
  const subsystemLabels = scope.subsystems.filter((s) => s in L.SUBSYSTEMS).map((s) => `subsystem:${s}`);
  const host = hostname();
  const won = runGh(() => L.claimIssue(ghRun, { slug, issue: issueNo, login, host, kind: 'interactive', nonce: randomUUID(), supersedes,
    settleMs: settleMs(), sleep: sleepSync, labels: [...subsystemLabels, ...opts.label] }));
  if (!won.won) {
    throw new Fail(`issue #${issueNo} was claimed first by ${L.describeClaim(won.winner)}: nothing was claimed (your marker, comment ` +
      `${won.claim.id}, is released; no assignment, label, branch or PR was made).`, 2);
  }
  say(`[start] claimed #${issueNo}: claim marker comment ${won.claim.id}${supersedes ? ` (supersedes comment ${supersedes})` : ''}; ` +
    `assigned to ${login || 'you'}, labelled status:in-progress`);
  const release = (why) => { try { L.releaseClaim(ghRun, { slug, issue: issueNo, claim: won.claim, login, reason: why }); } catch { /* reported by the caller */ } };
  try {
    if (takeBranch) return takeover(ctx, { slug, issueNo, branch: takeBranch, wt: wtFor, pr: theirPr, claim: won.claim, superseded: claims.winner, handover, login, host });
    // A fence against a claimant that has not seen this claim yet: its branch would show up here.
    const fence = git(['ls-remote', '--heads', 'origin', `refs/heads/task/${issueNo}-*`], { cwd: ctx.top }).out;
    if (fence) throw new Fail(`a branch for issue #${issueNo} appeared on origin while claiming (${fence.split(/\s+/)[1]}): the claim is released`, 2);
    gitOk(['worktree', 'add', '--no-track', '-b', branch, wt, `origin/${ctx.base}`], { cwd: ctx.top });
    const facts = { issue: issueNo, title: issue.title, scope, base: ctx.base, baseSha, login, host };
    gitOk(['commit', '--allow-empty', '-q', '-F', '-'], { cwd: wt, input: L.specMessage(facts) });
    gitOk(['push', '-q', '-u', 'origin', `${branch}:refs/heads/${branch}`], { cwd: wt, ...PUSH_ENV });
    say(`[start] ${branch} @ ${gitOk(['rev-parse', '--short', 'HEAD'], { cwd: wt })} pushed; worktree ${wt}`);
    const prArgs = ['pr', 'create', '-R', slug, '--draft', '--base', ctx.base, '--head', branch, '--title', L.prTitle(facts), '--body-file', '-',
      '--label', 'status:in-progress'];
    for (const l of [...subsystemLabels, ...opts.label]) prArgs.push('--label', l);
    const prUrl = ghOk(prArgs, { input: L.prBody(facts) }).split('\n').pop();
    say(`[start] draft PR: ${prUrl}`);
  } catch (e) {
    release(`start failed: ${String(e.message).slice(0, 300)}`);
    throw e;
  }
  say('');
  say('Next:');
  say(`  cd "${wt}"`);
  if (!existsSync(join(wt, 'node_modules'))) say('  npm ci                                   (dependencies are per worktree)');
  say('  implement and test; node scripts/dev/task.mjs checkpoint every 10-15 minutes');
  say('  node scripts/dev/task.mjs finish        when the change is done');
  return 0;
}

/** start --takeover, after the new claim won: the superseded (or handed-over) claim's branch in a worktree, a comment on its PR. */
function takeover(ctx, { slug, issueNo, branch, wt, pr, claim, superseded, handover = null, login, host }) {
  const local = git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: ctx.top }).code === 0;
  gitOk(local ? ['worktree', 'add', wt, branch] : ['worktree', 'add', '--track', '-b', branch, wt, `origin/${branch}`], { cwd: ctx.top });
  say(`[start] took over ${branch} in ${wt}`);
  const note = handover
    ? `Handed over by ${handover.login || 'its owner'} (release marker for claim comment ${handover.claim}): ${login || 'unknown'} continues ` +
      `on ${host} (claim marker comment ${claim.id} on #${issueNo}). The branch and this PR are now ${login || 'theirs'}'s (#352).`
    : `Taken over by ${login || 'unknown'} on ${host} (claim marker comment ${claim.id} on #${issueNo}): the claim in comment ` +
      `${superseded.id} (${superseded.login} on ${superseded.host}) had no activity for 72 hours (CONTRIBUTING.md, stale claims).`;
  if (pr) ghOk(['pr', 'comment', String(pr.number), '-R', slug, '--body-file', '-'], { input: note });
  say(`[start] ${pr ? `commented on PR #${pr.number}` : 'no open PR for that branch: open one with gh pr create --draft'}`);
  say('');
  say('Next:');
  say(`  cd "${wt}"`);
  if (!existsSync(join(wt, 'node_modules'))) say('  npm ci');
  say('  read the PR body and the last commits (task.mjs recover prints them); continue the task');
  return 0;
}

/** Releases this computer's live claim on an issue (or this login's, when none names this computer). */
function release(opts) {
  const ctx = context();
  const slug = needSlug(ctx);
  const n = Number(String(opts._[0] ?? '').replace(/^#/, ''));
  if (!n) throw new Fail('release needs an issue number');
  const login = gh(['api', 'user', '--jq', '.login']).out || '';
  const state = runGh(() => L.claimState(L.issueComments(ghRun, slug, n)));
  const mine = state.live.filter((c) => c.login === login);
  const here = mine.filter((c) => c.host === hostname());
  const pick = here.length ? here : mine;
  if (!pick.length) { say(`[release] ${login || 'you'} hold no live claim on #${n} (live: ${state.live.map(L.describeClaim).join('; ') || 'none'})`); return 1; }
  const to = typeof opts.to === 'string' && opts.to.trim() ? opts.to.trim().replace(/^@/, '') : null;
  for (const c of pick) {
    const reason = opts.reason || (to ? `handed over to ${to} (task.mjs release --to)` : 'released by its owner (task.mjs release)');
    runGh(() => L.releaseClaim(ghRun, { slug, issue: n, claim: c, login, reason, to }));
    say(`[release] released ${L.describeClaim(c)}${to ? `, handed over to ${to}` : ''}`);
  }
  if (to) {
    say(`#${n} is assigned to ${to} and stays labelled status:in-progress. ${to} continues on its branch and PR with:`);
    say(`  node scripts/dev/task.mjs start ${n} --takeover`);
    return 0;
  }
  say('Branches and PRs are untouched: close the draft PR yourself if the work stops.');
  return 0;
}

const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter((x) => x && x !== 'none');

/** Whose an open PR or an in-progress issue is, for the status tags: the in-progress assignees first, else the PR author. */
function ownersOf(p, issues) {
  if (!p) return [];
  const linked = 'author' in p ? issues.find((i) => (p.issues ?? []).includes(i.number)) : p;
  const assigned = (linked?.assignees ?? []).map((a) => a.login).filter(Boolean);
  return assigned.length ? assigned : 'author' in p && p.author ? [p.author] : [];
}

export function statusText(prs, issues, { base, slug, brief = false, now = Date.now(), login = '' } = {}) {
  const claimed = new Set(prs.flatMap((p) => p.issues));
  const orphan = issues.filter((i) => !claimed.has(i.number));
  const sorted = [...prs].sort((a, b) => Date.parse(b.lastPush) - Date.parse(a.lastPush));
  const age = (iso) => (iso ? L.fmtAge(now - Date.parse(iso)) : '?');
  // #352: with a login, every line says whose it is, so a founder's Claude leaves the other founder's work alone.
  const tag = (item) => {
    if (!login) return '';
    const owners = ownersOf(item, issues);
    if (!owners.length) return '';
    return owners.some((o) => sameLogin(o, login)) ? '[yours] ' : `[THEIRS: ${owners.join(', ')}] `;
  };
  const hint = `[devflow] you are ${login}: work tagged THEIRS is the other founder's and review only (comment on its PR); ` +
    `pick other work unless it is handed over to you (task.mjs release N --to ${login}) or the owner says otherwise`;
  const out = [];
  if (brief) {
    out.push(`[devflow] ${slug} · base ${base} · ${prs.length} open PR(s) · ${orphan.length} claim(s) without a PR`);
    for (const p of sorted.slice(0, 12)) {
      out.push(`  ${tag(p)}#${p.number} ${p.draft ? 'draft' : 'ready'} ${p.author} ${p.branch} · push ${age(p.lastPush)} ago · ci ${p.ci} · ${scopeSummary(p.scope)}`);
    }
    if (sorted.length > 12) out.push(`  ... and ${sorted.length - 12} more (node scripts/dev/task.mjs status)`);
    for (const i of orphan) out.push(`  ${tag(i)}#${i.number} claimed without a PR by ${(i.assignees ?? []).map((a) => a.login).join(',') || '?'} (${age(i.updatedAt)} ago): ${i.title}`);
    if (login) out.push(hint);
    return out.join('\n');
  }
  out.push(`Active work on ${slug} (base ${base})`);
  if (login) out.push(hint);
  out.push('', `Open pull requests (${prs.length}):`);
  for (const p of sorted) {
    out.push(`  ${tag(p)}#${p.number} [${p.draft ? 'draft' : 'ready'}] ${p.title}`);
    out.push(`      ${p.author} · ${p.branch} -> ${p.base} · last push ${age(p.lastPush)} ago · CI ${p.ci}${p.labels.length ? ` · ${p.labels.join(', ')}` : ''}`);
    out.push(`      scope: ${scopeSummary(p.scope)}${p.scope.interfaces.length ? ` · interfaces ${p.scope.interfaces.join(', ')}` : ''}`);
  }
  out.push('', `In progress without a PR (${orphan.length}):`);
  for (const i of orphan) out.push(`  ${tag(i)}#${i.number} ${i.title} · ${(i.assignees ?? []).map((a) => a.login).join(', ') || 'unassigned'} · updated ${age(i.updatedAt)} ago`);
  return out.join('\n');
}

export function statusBrief(cwd) {
  const ctx = context(cwd);
  return statusText(openPRs(ctx), inProgressIssues(ctx), { base: ctx.base, slug: ctx.slug, brief: true, login: currentLogin() });
}

function status(opts) {
  const ctx = context();
  say(statusText(openPRs(ctx), inProgressIssues(ctx), { base: ctx.base, slug: needSlug(ctx), brief: opts.brief, login: currentLogin() }));
  return 0;
}

/** owner-check [branch] (#352): exit 3 when the branch is another founder's work, else 0 (yours, unowned or unknown). */
function ownerCheck(opts) {
  const ctx = context();
  const branch = String(opts._[0] || ctx.branch || '').replace(/^refs\/heads\//, '');
  if (!branch) { say('[owner-check] no branch (detached HEAD): nothing to check'); return 0; }
  const login = currentLogin();
  if (!ctx.slug || !login) { say(`[owner-check] ${branch}: owner unknown (${!ctx.slug ? 'origin is not a GitHub repository' : 'gh is not signed in'})`); return 0; }
  const o = ownershipFor(ctx, branch, login);
  if (!o) { say(`[owner-check] ${branch}: owner unknown (GitHub could not be read)`); return 0; }
  if (o.owner === 'theirs') {
    process.stderr.write(`[owner-check] ${branch} is ${o.who}'s (${o.by}), not ${login}'s: review only.\n${handBackSteps(o, login)}\n`);
    return 3;
  }
  say(o.owner === 'mine' ? `[owner-check] ${branch}: yours (${o.by})` : `[owner-check] ${branch}: no owner found`);
  return 0;
}

function overlap(opts) {
  const ctx = context();
  const prs = openPRs(ctx);
  let mine, label;
  if (opts.pr) {
    const p = prs.find((x) => x.number === Number(opts.pr));
    if (!p) throw new Fail(`PR #${opts.pr} is not an open pull request`);
    mine = { issue: p.issues[0] ?? null, branch: p.branch, files: p.files, scope: p.scope };
    label = `#${p.number} (${p.branch})`;
  } else {
    refuseProtected(ctx, 'overlap');
    gitOk(['fetch', 'origin', '--quiet'], { cwd: ctx.top });
    const p = prs.find((x) => x.branch === ctx.branch);
    mine = { issue: L.issueFromBranch(ctx.branch) ?? p?.issues[0] ?? null, branch: ctx.branch, files: myFiles(ctx), scope: p?.scope ?? L.parseScope('') };
    label = ctx.branch;
  }
  const others = prs.filter((x) => x.branch !== mine.branch);
  const rep = L.overlapReport(mine, others, { basePaths: basePaths(ctx) });
  printOverlap(rep, `overlap: ${label}${mine.issue ? ` (issue #${mine.issue})` : ''}, ${mine.files.length} changed file(s), against ${others.length} open PR(s)`);
  return rep.code;
}

function scanSecrets(ctx, files) {
  const bad = [];
  for (const f of files) {
    if (f.change === 'DELETED') continue;
    const why = L.secretFileReason(f.path);
    if (why) bad.push(`${f.path}: ${why}`);
  }
  const diff = git(['diff', 'HEAD', '--no-color', '--no-ext-diff', '-U0'], { cwd: ctx.top }).out;
  const added = L.addedLinesByFile(diff);
  const tracked = new Set(git(['ls-files'], { cwd: ctx.top }).out.split('\n'));
  for (const f of files) {
    if (f.change === 'DELETED' || tracked.has(f.path) || added[f.path]) continue;
    const p = join(ctx.top, f.path);
    try {
      if (statSync(p).size > 2 * 1024 * 1024) continue;
      const text = readFileSync(p, 'utf8');
      if (!text.includes('\u0000')) added[f.path] = text;
    } catch { /* unreadable: skip */ }
  }
  for (const [path, text] of Object.entries(added)) {
    for (const hit of L.secretFindings(text)) bad.push(`${path}: looks like a ${hit.name} (added line ${hit.line} of the change)`);
  }
  return bad;
}

function checkpoint(opts) {
  const ctx = context();
  refuseProtected(ctx, 'checkpoint');
  ownerGuard(ctx, opts, 'checkpoint');
  if (git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: ctx.top }).code === 0) {
    throw new Fail('a merge is in progress: resolve the conflicts, git add the files and git commit, then checkpoint.');
  }
  const porcelain = gitOk(['status', '--porcelain', '-uall'], { cwd: ctx.top });
  const files = L.filesFromPorcelain(porcelain);
  if (files.length) {
    const bad = scanSecrets(ctx, files);
    if (bad.length) {
      say('[checkpoint] refused: these look like secrets. Nothing was committed.');
      for (const b of bad) say(`  ${b}`);
      say('Move secrets out of the repo (or add the file to .gitignore). A founder who has checked a false alarm commits by hand.');
      return 1;
    }
    const stage = L.pathsToStage(porcelain); // a git rm deletion is already staged (#346)
    for (let i = 0; i < stage.length; i += 100) gitOk(['add', '-A', '--', ...stage.slice(i, i + 100)], { cwd: ctx.top });
    const n = L.issueFromBranch(ctx.branch);
    const summary = opts._.join(' ').trim() || `${files.length} file(s): ${files.slice(0, 3).map((f) => basename(f.path)).join(', ')}${files.length > 3 ? ', ...' : ''}`;
    gitOk(['commit', '-q', '-m', `wip${n ? `(#${n})` : ''}: checkpoint — ${L.withoutClosingKeywords(summary)}`], { cwd: ctx.top });
    say(`[checkpoint] committed ${gitOk(['rev-parse', '--short', 'HEAD'], { cwd: ctx.top })}: ${files.length} file(s)`);
  }
  const upstream = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { cwd: ctx.top });
  const ahead = upstream.code === 0 ? Number(gitOk(['rev-list', '--count', '@{u}..HEAD'], { cwd: ctx.top })) : 1;
  if (!files.length && !ahead) { say('[checkpoint] nothing to commit or push: already safe on origin.'); return 0; }
  const push = git(['push', '-q', '-u', 'origin', ctx.branch], { cwd: ctx.top, ...PUSH_ENV });
  if (push.code !== 0) throw new Fail(`push failed (the commit is safe locally): ${push.err}`);
  say(`[checkpoint] pushed to origin/${ctx.branch}`);
  return 0;
}

function syncBranch(ctx) {
  const dirty = gitOk(['status', '--porcelain', '--untracked-files=no'], { cwd: ctx.top });
  if (dirty) throw new Fail('uncommitted changes: run node scripts/dev/task.mjs checkpoint first, then sync.');
  gitOk(['fetch', 'origin', '--prune', '--quiet'], { cwd: ctx.top });
  const behind = Number(gitOk(['rev-list', '--count', `HEAD..origin/${ctx.base}`], { cwd: ctx.top }));
  if (!behind) { say(`[sync] up to date with origin/${ctx.base}`); return true; }
  const r = git(['merge', '--no-edit', `origin/${ctx.base}`], { cwd: ctx.top });
  if (r.code !== 0) {
    const conflicts = git(['diff', '--name-only', '--diff-filter=U'], { cwd: ctx.top }).out.split('\n').filter(Boolean);
    say(`[sync] merging origin/${ctx.base} stopped with ${conflicts.length} conflict(s):`);
    for (const c of conflicts) say(`  ${c}`);
    if (!conflicts.length) say(`  ${r.err || r.out}`);
    say('Resolve each file, git add it, then git commit (or git merge --abort to undo). Never rebase or force-push.');
    return false;
  }
  say(`[sync] merged ${behind} commit(s) from origin/${ctx.base}. Push it with: node scripts/dev/task.mjs checkpoint`);
  return true;
}

function sync(opts) {
  const ctx = context();
  refuseProtected(ctx, 'sync');
  ownerGuard(ctx, opts, 'sync');
  return syncBranch(ctx) ? 0 : 1;
}

function stale(opts) {
  const ctx = context();
  const hours = Number(opts.hours ?? 24);
  const prs = openPRs(ctx);
  const items = L.staleItems({ prs, issues: inProgressIssues(ctx), now: Date.now(), hours });
  say(`Stale: no push for ${hours} h (PRs), or status:in-progress with no PR after 2 h (issues)`);
  for (const p of items.prs) say(`  PR #${p.number} ${p.branch} (${p.author}): no push for ${p.idle}${p.takeover ? ' — over 72 h: may be taken over after a comment' : ''}`);
  for (const i of items.issues) say(`  issue #${i.number} ${i.title}: in progress ${i.idle} with no PR`);
  if (!items.prs.length && !items.issues.length) say('  nothing stale');
  if (!opts.comment) return 0;
  const MARK = '<!-- devflow:stale -->';
  for (const p of items.prs) {
    const comments = ghJson(['pr', 'view', String(p.number), '-R', ctx.slug, '--json', 'comments'])?.comments ?? [];
    if (comments.some((c) => c.body?.includes(MARK) && Date.parse(c.createdAt) > Date.parse(p.lastPush))) { say(`  #${p.number}: already asked since the last push`); continue; }
    ghOk(['pr', 'comment', String(p.number), '-R', ctx.slug, '--body-file', '-'], {
      input: `${MARK}\nNo push to \`${p.branch}\` for ${p.idle} (author: ${p.author}). Is this still active? Push a checkpoint or reply here.\n` +
        'CONTRIBUTING.md: 24 h without a push is stale; after 72 h someone may take the task over after commenting here.',
    });
    say(`  #${p.number}: asked on the PR`);
  }
  for (const i of items.issues) {
    ghOk(['issue', 'comment', String(i.number), '-R', ctx.slug, '--body-file', '-'], {
      input: `${MARK}\nThis issue is labelled status:in-progress but has no draft PR after ${i.idle}. Open it with \`node scripts/dev/task.mjs start ${i.number}\`, or remove the label to release the claim.`,
    });
    say(`  issue #${i.number}: asked on the issue`);
  }
  return 0;
}

function worktrees(ctx) {
  const out = [];
  let cur = null;
  for (const line of gitOk(['worktree', 'list', '--porcelain'], { cwd: ctx.top }).split('\n')) {
    if (line.startsWith('worktree ')) { cur = { path: resolve(line.slice(9)), branch: null }; out.push(cur); }
    else if (line.startsWith('branch ') && cur) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
  }
  return out;
}

function recover(opts) {
  const ctx = context();
  const slug = needSlug(ctx);
  const target = String(opts._[0] ?? '').replace(/^#/, '');
  if (!target) throw new Fail('recover needs an issue number, a PR number or a branch');
  gitOk(['fetch', 'origin', '--prune', '--quiet'], { cwd: ctx.top });
  let branch = null, pr = null;
  if (/^\d+$/.test(target)) {
    const n = Number(target);
    const asPr = gh(['pr', 'view', target, '-R', slug, '--json', 'number,headRefName,state']);
    if (asPr.code === 0) branch = JSON.parse(asPr.out).headRefName;
    else {
      pr = openPRs(ctx).find((p) => p.issues.includes(n));
      branch = pr?.branch ?? git(['ls-remote', '--heads', 'origin', `refs/heads/task/${n}-*`], { cwd: ctx.top }).out.split(/\s+/)[1]?.replace(/^refs\/heads\//, '') ?? null;
    }
    if (!branch) throw new Fail(`no pull request or task/${n}-* branch found for #${n}`);
  } else branch = target.replace(/^origin\//, '');
  if (git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], { cwd: ctx.top }).code !== 0) throw new Fail(`origin/${branch} does not exist`);

  // The PR first (#352): a merged or closed PR is finished work, never something to continue.
  const view = gh(['pr', 'list', '-R', slug, '--head', branch, '--state', 'all', '--json', 'number,title,url,state,isDraft,body,headRefName', '--limit', '5']);
  const rows = view.code === 0 ? (JSON.parse(view.out || '[]') ?? []).filter((x) => !x.headRefName || x.headRefName === branch) : [];
  const p = rows.find((x) => x.state === 'OPEN') ?? rows[0] ?? null;
  if (p && p.state !== 'OPEN') {
    throw new Fail(`PR #${p.number} for ${branch} is ${p.state}: nothing to continue. Pick other work (node scripts/dev/task.mjs status); ` +
      'a follow-up gets its own issue and branch.');
  }
  const login = currentLogin();
  const own = ownershipFor(ctx, branch, login);
  const theirs = own?.owner === 'theirs';

  let wt = worktrees(ctx).find((w) => w.branch === branch)?.path;
  if (wt) say(`[recover] ${branch} is already checked out in ${wt}`);
  else {
    wt = join(ctx.mainRoot, '.worktrees', L.worktreeNameFor(branch));
    if (existsSync(wt)) throw new Fail(`${wt} exists but is not a worktree of ${branch}; move it aside first`);
    const local = git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: ctx.top }).code === 0;
    gitOk(local ? ['worktree', 'add', wt, branch] : ['worktree', 'add', '--track', '-b', branch, wt, `origin/${branch}`], { cwd: ctx.top });
    say(`[recover] created worktree ${wt} on ${branch}`);
  }
  const dirty = gitOk(['status', '--porcelain'], { cwd: wt });
  const behind = Number(git(['rev-list', '--count', `HEAD..origin/${branch}`], { cwd: wt }).out || 0);
  if (behind && !dirty) { gitOk(['merge', '--ff-only', '-q', `origin/${branch}`], { cwd: wt }); say(`[recover] fast-forwarded ${behind} commit(s) from origin/${branch}`); }
  else if (behind) say(`[recover] origin/${branch} is ${behind} commit(s) ahead, but the worktree has uncommitted files: decide before merging`);

  say('');
  if (theirs) {
    say(`READ-ONLY: ${branch} is ${own.who}'s work (${own.by}), not ${login}'s. Review it; do not commit, checkpoint, finish or ` +
      `dispatch a builder on it. Findings go to ${own.who} as a comment on the PR.\n`);
  }
  if (p) {
    say(`PR #${p.number} [${p.state}${p.isDraft ? ', draft' : ''}] ${p.title}\n${p.url}\n`);
    say(p.body.trim());
  } else say(`(no pull request for ${branch})`);
  say('\nLast commits:');
  say(gitOk(['log', '--oneline', '-10', 'HEAD'], { cwd: wt }).split('\n').map((l) => `  ${l}`).join('\n'));
  const issue = L.issueFromBranch(branch) ?? (p ? L.issuesClosedBy(p.body)[0] : null);
  if (issue) {
    const c = gh(['issue', 'view', String(issue), '-R', slug, '--json', 'comments']);
    const handoff = c.code === 0 ? (JSON.parse(c.out).comments ?? []).filter((x) => /^##\s*Handoff/.test(x.body ?? '')).pop() : null;
    if (handoff) say(`\nLatest handoff on issue #${issue} (${handoff.createdAt}):\n${handoff.body.trim()}`);
  }
  if (dirty) say(`\nUncommitted files in the worktree (from an earlier session; never discard them unasked):\n${dirty}`);
  say('\nNext:');
  if (theirs) {
    say(`  review only: read it in ${wt}; put findings on the PR for ${own.who}`);
    say(handBackSteps(own, login));
    return 0;
  }
  say(`  cd "${wt}"`);
  if (!existsSync(join(wt, 'node_modules'))) say('  npm ci');
  say('  read the Scope block and the last commits above; continue the task');
  say('  node scripts/dev/task.mjs checkpoint every 10-15 minutes; node scripts/dev/task.mjs finish when done');
  return 0;
}

function runNode(cwd, script, args, timeout) {
  const r = sh(process.execPath, [script, ...args], { cwd, timeout });
  return { ...r, text: `${r.out}\n${r.err}`.replace(/\x1b\[[0-9;]*m/g, '') };
}

function finish(opts) {
  const ctx = context();
  refuseProtected(ctx, 'finish');
  ownerGuard(ctx, opts, 'finish');
  if (gitOk(['status', '--porcelain'], { cwd: ctx.top })) throw new Fail('uncommitted changes: run node scripts/dev/task.mjs checkpoint first.');
  if (!syncBranch(ctx)) return 1;
  const results = [];
  let failed = false;
  const record = (name, ok, lines) => { results.push({ name, ok, lines }); if (!ok) failed = true; say(`[finish] ${ok ? 'PASS' : 'FAIL'} ${name}${lines.length ? `\n${lines.map((l) => `    ${l}`).join('\n')}` : ''}`); };

  const prs = openPRs(ctx);
  const mine = prs.find((x) => x.branch === ctx.branch);
  const rep = L.overlapReport({ issue: L.issueFromBranch(ctx.branch) ?? mine?.issues[0] ?? null, branch: ctx.branch, files: myFiles(ctx), scope: mine?.scope ?? L.parseScope('') },
    prs.filter((x) => x.branch !== ctx.branch), { basePaths: basePaths(ctx) });
  record('overlap', rep.code !== 2, [...rep.blocking.map((b) => `BLOCKING ${b}`), ...rep.warnings.map((w) => `WARNING ${w}`)]);

  const checkRepo = join(ctx.top, 'scripts', 'dev', 'check-repo.mjs');
  if (existsSync(checkRepo)) {
    const r = runNode(ctx.top, checkRepo, [], 120_000);
    record('node scripts/dev/check-repo.mjs', r.code === 0, r.text.split('\n').filter((l) => /FAIL|error/i.test(l)).slice(0, 10));
  }
  const tsc = join(ctx.top, 'node_modules', 'typescript', 'bin', 'tsc');
  const vitest = join(ctx.top, 'node_modules', 'vitest', 'vitest.mjs');
  if (!existsSync(tsc) || !existsSync(vitest)) {
    record('dependencies', false, ['node_modules is missing in this worktree: run npm ci, then finish again']);
  } else {
    const t = runNode(ctx.top, tsc, ['--noEmit'], 600_000);
    const errors = t.text.split('\n').filter((l) => /error TS\d+/.test(l));
    record('typecheck (tsc --noEmit)', t.code === 0, t.code === 0 ? ['0 errors'] : [`${errors.length} error(s)`, ...errors.slice(0, 10)]);
    const changed = gitOk(['diff', '--name-only', `origin/${ctx.base}...HEAD`], { cwd: ctx.top }).split('\n').filter(Boolean);
    const tests = gitOk(['ls-files', 'test'], { cwd: ctx.top }).split('\n').filter((p) => /\.test\.ts$/.test(p));
    const picked = opts.tests ? { files: list(String(opts.tests).split(/\s+/)), dropped: [] }
      : L.targetedTests(changed, tests, (f) => { try { return readFileSync(join(ctx.top, f), 'utf8'); } catch { return ''; } });
    if (picked.dropped.length) say(`[finish] ${picked.dropped.length} more matching test file(s) not run (limit 25): ${picked.dropped.join(' ')}`);
    if (picked.files.length) {
      const v = runNode(ctx.top, vitest, ['run', ...picked.files], 1_800_000);
      const summary = v.text.split('\n').filter((l) => /^\s*(Test Files|Tests|Duration)\s/.test(l)).map((l) => l.trim());
      record(`vitest run ${picked.files.join(' ')}`, v.code === 0, summary.length ? summary : v.text.trim().split('\n').slice(-8));
    } else results.push({ name: 'targeted tests', ok: true, lines: ['no test file matches the changed files'] });
  }
  if (failed) { say('\n[finish] checks failed: fix them, checkpoint, and run finish again. The PR stays a draft.'); return 1; }

  gitOk(['push', '-q', '-u', 'origin', ctx.branch], { cwd: ctx.top, ...PUSH_ENV });
  if (!mine) { say(`[finish] checks passed and pushed, but ${ctx.branch} has no open PR: open one with gh pr create --base ${ctx.base}`); return 1; }
  const body = ['## Verification (task.mjs finish)', `Head \`${gitOk(['rev-parse', '--short', 'HEAD'], { cwd: ctx.top })}\`, merged with \`origin/${ctx.base}\`.`, '```',
    ...results.flatMap((r) => [`${r.ok ? 'PASS' : 'FAIL'} ${r.name}`, ...r.lines.map((l) => `    ${l}`)]), '```', '', 'Ready for review. A founder merges; AI never merges.'].join('\n');
  ghOk(['pr', 'comment', String(mine.number), '-R', ctx.slug, '--body-file', '-'], { input: body });
  if (mine.draft) ghOk(['pr', 'ready', String(mine.number), '-R', ctx.slug]);
  ghOk(['pr', 'edit', String(mine.number), '-R', ctx.slug, '--add-label', 'status:needs-review', '--remove-label', 'status:in-progress']);
  say(`[finish] PR #${mine.number} is ready for review and labelled status:needs-review: ${mine.url}`);
  say('Next: ask for review (review-task skill). A founder merges.');
  return 0;
}

// ---- safe worktree removal ----------------------------------------------------------------------
// git worktree remove deletes recursively and, on Windows, follows a directory junction such as a node_modules linked
// from another worktree, emptying the shared target (happened 2026-12-05, docs/dev/LESSONS.md). Unlink every symlink or
// junction near the top of a worktree first. A real node_modules is not searched: links inside it point into the
// worktree itself. Returns the paths unlinked.
export function unlinkLinks(root, maxDepth = 3) {
  const removed = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === '.git') continue;
      const p = join(dir, e.name);
      let st;
      try { st = lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) {
        try { unlinkSync(p); } catch { rmdirSync(p); }
        removed.push(p);
      } else if (st.isDirectory() && depth < maxDepth && e.name !== 'node_modules') walk(p, depth + 1);
    }
  };
  walk(root, 1);
  return removed;
}

function cleanup(opts) {
  const ctx = context();
  const slug = needSlug(ctx);
  gitOk(['fetch', 'origin', '--prune', '--quiet'], { cwd: ctx.top });
  const prefix = join(ctx.mainRoot, '.worktrees');
  let removed = 0;
  for (const w of worktrees(ctx)) {
    if (!w.branch?.startsWith('task/') || !w.path.toLowerCase().startsWith(prefix.toLowerCase())) continue;
    const r = gh(['pr', 'list', '-R', slug, '--head', w.branch, '--state', 'all', '--json', 'number,state', '--limit', '5']);
    const found = r.code === 0 ? JSON.parse(r.out) : [];
    if (!found.length || found.some((p) => p.state === 'OPEN')) continue; // no PR yet, or still open: keep
    const pr = found[0];
    const dirty = git(['status', '--porcelain'], { cwd: w.path }).out;
    if (dirty) { say(`keep   ${w.path}: PR #${pr.number} ${pr.state}, but it has uncommitted files`); continue; }
    const onRemote = git(['branch', '-r', '--contains', 'HEAD'], { cwd: w.path }).out.trim();
    if (!onRemote) { say(`keep   ${w.path}: PR #${pr.number} ${pr.state}, but it has commits that are on no remote branch`); continue; }
    if (opts['dry-run']) { say(`would remove ${w.path} (PR #${pr.number} ${pr.state})`); continue; }
    const links = unlinkLinks(w.path); // never let git follow a junction into a shared folder
    if (links.length) say(`unlinked ${links.length} link(s) in ${w.path} first: ${links.map((l) => basename(l)).join(', ')}`);
    const rm = git(['worktree', 'remove', w.path], { cwd: ctx.top });
    if (rm.code !== 0) { say(`keep   ${w.path}: git worktree remove failed: ${rm.err}`); continue; }
    const del = git(['branch', '-d', w.branch], { cwd: ctx.top });
    say(`removed ${w.path} (PR #${pr.number} ${pr.state})${del.code === 0 ? `; deleted local branch ${w.branch}` : `; local branch ${w.branch} kept (${del.err.split('\n')[0]})`}`);
    removed++;
  }
  say(`cleanup: ${opts['dry-run'] ? 'dry run' : `${removed} worktree(s) removed`}. Remote branches are deleted by GitHub on merge, never by this tool.`);
  return 0;
}

// ---- arguments -----------------------------------------------------------------------------------
const BOOLEAN = new Set(['brief', 'comment', 'force', 'dry-run', 'help', 'takeover']);
export function parseArgs(argv) {
  const opts = { _: [], label: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { opts._.push(a); continue; }
    const [k, v] = a.slice(2).split(/=(.*)/s);
    if (BOOLEAN.has(k)) { opts[k] = true; continue; }
    const val = v ?? argv[++i];
    if (k === 'label') opts.label.push(val); else opts[k] = val;
  }
  return opts;
}

const COMMANDS = { doctor, start, release, status, overlap, checkpoint, sync, stale, recover, finish, cleanup, 'owner-check': ownerCheck };

export function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help' || !COMMANDS[cmd]) { say(HELP); return cmd && !['help', '--help'].includes(cmd) ? 1 : 0; }
  try { return COMMANDS[cmd](parseArgs(rest)); }
  catch (e) {
    if (e instanceof Fail) { process.stderr.write(`[${cmd}] ${e.message}\n`); return e.code; }
    throw e;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
