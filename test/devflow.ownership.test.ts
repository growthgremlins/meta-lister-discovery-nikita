import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * Whose work is it (issue #352). Another founder's issue, branch or PR is review-only for this founder's Claude unless
 * it was handed over (task.mjs release N --to <login>) or the owner said so (--owner-ok "<their words>"). status tags
 * each line yours or THEIRS; checkpoint, finish and the pre-push hook refuse to write to someone else's task branch;
 * recover prints READ-ONLY for it and stops on a merged or closed PR. The CLI runs as a real child process against
 * scratch clones of a local bare remote, with test/fixtures/devflow/fake-gh.mjs (stateful: two logins act as two people)
 * in place of the GitHub CLI. No network. Scratch folders are named meta-lister-* so test/setup/temp-cleanup.ts removes them.
 */
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TASK = path.join(ROOT, 'scripts', 'dev', 'task.mjs');
const LIB = path.join(ROOT, 'scripts', 'dev', 'devflow-lib.mjs');
const FAKE_GH = path.join(ROOT, 'test', 'fixtures', 'devflow', 'fake-gh.mjs');
const HOOK_SOURCE = path.join(ROOT, '.claude', 'git-hooks', 'pre-push');

type Own = { owner: 'mine' | 'theirs' | 'unowned'; who: string | null; by: string | null };
type Comment = { id: number; author: string | null; body: string; createdAt: string | null; updatedAt: string | null };
type Claim = { id: number; login: string | null; live: boolean; supersedes: number | null };
type Lib = {
  branchOwnership(o: { login?: string | null; winner?: { login: string | null } | null; lastRelease?: { to?: string | null } | null; assignees?: string[]; prAuthor?: string | null }): Own;
  claimBody(o: { issue: number; nonce: string; login: string; host: string }): string;
  releaseBody(o: { claim: number; nonce: string; login: string; reason?: string; to?: string | null }): string;
  claimState(c: Comment[]): { claims: Claim[]; live: Claim[]; winner: Claim | null; releases: { claim: number; to: string | null; login: string | null }[] };
};
type Task = {
  statusText(prs: unknown[], issues: unknown[], o: { base: string; slug: string; brief?: boolean; login?: string | null; now?: number }): string;
  prFromNode(n: unknown): unknown;
};
let L: Lib;
let T: Task;
beforeAll(async () => {
  L = (await import(pathToFileURL(LIB).href)) as Lib;
  T = (await import(pathToFileURL(TASK).href)) as Task;
});

// ---- helpers (the same scratch world as test/devflow.task.test.ts) --------------------------------
const scratch = (tag: string) => mkdtempSync(path.join(tmpdir(), `meta-lister-devflow-${tag}-`));
const GIT_ENV = { GIT_AUTHOR_NAME: 'devflow-test', GIT_AUTHOR_EMAIL: 'devflow@test.invalid', GIT_COMMITTER_NAME: 'devflow-test', GIT_COMMITTER_EMAIL: 'devflow@test.invalid' };
function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}
type World = { base: string; remote: string; clone: string; data: string; log: string; state?: string };
function world(tag: string): World {
  const base = scratch(tag);
  const remote = path.join(base, 'remote.git');
  const seed = path.join(base, 'seed');
  git(base, 'init', '-q', '--bare', remote);
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(base, 'clone', '-q', remote, seed);
  git(seed, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const all = { '.github/devflow.json': '{"base":"main"}\n', 'src/cloud/migrations/0001_init.ts': 'export {}\n', 'src/a.ts': 'export const a = 1;\n', '.gitignore': '.worktrees/\n' };
  for (const [p, text] of Object.entries(all)) { mkdirSync(path.dirname(path.join(seed, p)), { recursive: true }); writeFileSync(path.join(seed, p), text); }
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'seed');
  git(seed, 'push', '-q', 'origin', 'main');
  const clone = path.join(base, 'clone');
  git(base, 'clone', '-q', remote, clone);
  const data = path.join(base, 'gh.json');
  writeFileSync(data, JSON.stringify({ login: 'founder-a', prs: [], issues: [] }));
  return { base, remote, clone, data, log: path.join(base, 'gh.log') };
}
const stateful = (w: World): World => ({ ...w, state: path.join(w.base, 'gh-state.json') });
function taskEnv(w: World, extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env, ...GIT_ENV, DEVFLOW_FAKE_GH: FAKE_GH, DEVFLOW_FAKE_GH_DATA: w.data, DEVFLOW_FAKE_GH_LOG: w.log,
    DEVFLOW_REPO: 'o/r', DEVFLOW_CLAIM_SETTLE_MS: '50', ...(w.state ? { DEVFLOW_FAKE_GH_STATE: w.state } : {}), ...extra };
  delete env.DREIDAS_BASE;
  delete env.DEVFLOW_NOW;
  delete env.DEVFLOW_OWNER_CHECKED;
  if (!extra.DEVFLOW_FAKE_GH_LOGIN) delete env.DEVFLOW_FAKE_GH_LOGIN;
  return env;
}
function taskAs(w: World, cwd: string, extra: Record<string, string>, ...args: string[]) {
  const r = spawnSync(process.execPath, [TASK, ...args], { cwd, encoding: 'utf8', env: taskEnv(w, extra), timeout: 60_000 });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}
const task = (w: World, cwd: string, ...args: string[]) => taskAs(w, cwd, {}, ...args);
type GhState = {
  issues: Record<string, { number: number; labels: string[]; assignees: string[] }>;
  comments: { id: number; issue: number; user: string; body: string; created_at: string; updated_at: string }[];
  prs: { number: number; headRefName: string; author: string; state: string; isDraft: boolean; body: string; comments: { body: string }[] }[];
};
const ghState = (w: World) => JSON.parse(readFileSync(w.state!, 'utf8')) as GhState;
const libComments = (st: GhState): Comment[] => st.comments.map((c) => ({ id: c.id, author: c.user, body: c.body, createdAt: c.created_at, updatedAt: c.updated_at }));
const node = (o: { number: number; branch: string; body?: string; author?: string; draft?: boolean }) => ({
  number: o.number, title: `PR ${o.number}`, url: `https://github.com/o/r/pull/${o.number}`, isDraft: o.draft ?? true, headRefName: o.branch, baseRefName: 'main',
  updatedAt: new Date().toISOString(), body: o.body ?? '', author: { login: o.author ?? 'founder-b' }, labels: { nodes: [{ name: 'status:in-progress' }] },
  commits: { nodes: [{ commit: { oid: 'abc', committedDate: new Date().toISOString(), statusCheckRollup: { state: 'SUCCESS' } } }] },
  files: { totalCount: 0, nodes: [] },
});
const setData = (w: World, d: Record<string, unknown>) => writeFileSync(w.data, JSON.stringify({ login: 'founder-a', prs: [], issues: [], ...d }));

const issue12 = { issue: { number: 12, title: 'Inbox retry', state: 'OPEN', assignees: [], labels: [], url: 'u' } };
const ALICE = { DEVFLOW_FAKE_GH_LOGIN: 'alice' };
const BOB = { DEVFLOW_FAKE_GH_LOGIN: 'bob' };
const BRANCH = 'task/12-inbox-retry';

/** Alice starts issue 12: her claim, her branch on origin, her draft PR #100. */
function aliceStarted(tag: string): World {
  const w = stateful(world(tag));
  setData(w, issue12);
  const s = taskAs(w, w.clone, ALICE, 'start', '12', '--paths', 'src/worker/inbox/**');
  expect(s.status, s.out).toBe(0);
  return w;
}
const aliceWt = (w: World) => path.join(w.clone, '.worktrees', '12-inbox-retry');
/** Bob's own clone, on Alice's branch (what Founder B's Claude did with Founder A's PRs). */
function bobOnHerBranch(w: World, name = 'bob'): string {
  const dir = path.join(w.base, name);
  git(w.base, 'clone', '-q', w.remote, dir);
  git(dir, 'checkout', '-q', BRANCH);
  return dir;
}
function freshClone(w: World, name: string): string {
  const dir = path.join(w.base, name);
  git(w.base, 'clone', '-q', w.remote, dir);
  return dir;
}
const remoteTip = (w: World) => git(w.remote, 'rev-parse', `refs/heads/${BRANCH}`);

// ---- pure logic --------------------------------------------------------------------------------
describe('devflow-lib: branchOwnership decides yours, theirs or unowned', () => {
  it('the live claim decides first, case-insensitive, over assignees and the PR author', () => {
    expect(L.branchOwnership({ login: 'founder-a', winner: { login: 'Founder-B' }, assignees: ['founder-a'], prAuthor: 'founder-a' }))
      .toEqual({ owner: 'theirs', who: 'Founder-B', by: 'claim' });
    expect(L.branchOwnership({ login: 'FOUNDER-A', winner: { login: 'founder-a' }, assignees: ['founder-b'], prAuthor: 'founder-b' }))
      .toEqual({ owner: 'mine', who: 'founder-a', by: 'claim' });
  });

  it('without a live claim, a handover in the latest release decides', () => {
    expect(L.branchOwnership({ login: 'bob', winner: null, lastRelease: { to: 'bob' }, prAuthor: 'alice' })).toEqual({ owner: 'mine', who: 'bob', by: 'handover' });
    expect(L.branchOwnership({ login: 'carol', lastRelease: { to: 'bob' }, prAuthor: 'carol' })).toEqual({ owner: 'theirs', who: 'bob', by: 'handover' });
    // a plain release hands nothing over: the next rule decides
    expect(L.branchOwnership({ login: 'founder-a', lastRelease: { to: null }, prAuthor: 'founder-b' })).toEqual({ owner: 'theirs', who: 'founder-b', by: 'pr' });
  });

  it('then the in-progress assignees, then the PR author', () => {
    expect(L.branchOwnership({ login: 'founder-a', assignees: ['founder-b'], prAuthor: 'founder-a' })).toEqual({ owner: 'theirs', who: 'founder-b', by: 'assignee' });
    expect(L.branchOwnership({ login: 'founder-a', assignees: ['founder-b', 'founder-a'] })).toMatchObject({ owner: 'mine', by: 'assignee' });
    expect(L.branchOwnership({ login: 'founder-a', assignees: ['founder-b', 'dana'] })).toEqual({ owner: 'theirs', who: 'founder-b, dana', by: 'assignee' });
    expect(L.branchOwnership({ login: 'founder-a', assignees: [], prAuthor: 'founder-b' })).toEqual({ owner: 'theirs', who: 'founder-b', by: 'pr' });
    expect(L.branchOwnership({ login: 'founder-a', prAuthor: 'Founder-A' })).toEqual({ owner: 'mine', who: 'Founder-A', by: 'pr' });
  });

  it('is unowned with nothing to go on, or without a login to compare', () => {
    expect(L.branchOwnership({ login: 'founder-a' })).toEqual({ owner: 'unowned', who: null, by: null });
    expect(L.branchOwnership({ login: null, winner: { login: 'founder-b' } }).owner).toBe('unowned');
    expect(L.branchOwnership({ login: '', prAuthor: 'founder-b' }).owner).toBe('unowned');
  });
});

describe('devflow-lib: a release can hand the work over', () => {
  it('releaseBody carries `to`; claimState reads it and the claim is dead', () => {
    const claim = { id: 5, author: 'alice', body: L.claimBody({ issue: 12, nonce: 'n1', login: 'alice', host: 'pc' }), createdAt: null, updatedAt: null };
    const text = L.releaseBody({ claim: 5, nonce: 'n1', login: 'alice', reason: 'bob takes the inbox work', to: 'bob' });
    expect(text).toContain('handed over to bob');
    const st = L.claimState([claim, { id: 6, author: 'alice', body: text, createdAt: null, updatedAt: null }]);
    expect(st.live).toEqual([]);
    expect(st.releases.at(-1)).toMatchObject({ claim: 5, to: 'bob', login: 'alice' });
    const plain = L.claimState([claim, { id: 6, author: 'alice', body: L.releaseBody({ claim: 5, nonce: 'n1', login: 'alice' }), createdAt: null, updatedAt: null }]);
    expect(plain.releases.at(-1)?.to ?? null).toBeNull();
    expect(L.releaseBody({ claim: 5, nonce: 'n1', login: 'alice', to: 'b<o>b' })).toContain('"to":"b-o-b"');
  });
});

describe('task.mjs status: every line says yours or THEIRS', () => {
  const now = Date.now();
  const iso = new Date(now - 3600_000).toISOString();
  const prs = () => [
    T.prFromNode(node({ number: 301, branch: 'task/300-inbox-retry', author: 'founder-b', body: 'Closes #300' })),
    T.prFromNode(node({ number: 302, branch: 'task/305-sold-page', author: 'founder-a', body: 'Closes #305' })),
    T.prFromNode(node({ number: 303, branch: 'task/306-handed', author: 'founder-a', body: 'Closes #306' })),
  ];
  const issues = [
    { number: 306, title: 'Handed to Founder B', assignees: [{ login: 'founder-b' }], updatedAt: iso, url: 'u' },
    { number: 310, title: 'Founder B claim', assignees: [{ login: 'founder-b' }], updatedAt: iso, url: 'u' },
    { number: 311, title: 'Founder A claim', assignees: [{ login: 'founder-a' }], updatedAt: iso, url: 'u' },
  ];

  it('brief: a prefix before #N, the in-progress assignee over the PR author, and a hint naming you', () => {
    const text = T.statusText(prs(), issues, { base: 'main', slug: 'o/r', brief: true, login: 'founder-a', now });
    expect(text).toContain('[THEIRS: founder-b] #301 draft founder-b task/300-inbox-retry');
    expect(text).toContain('[yours] #302 draft founder-a task/305-sold-page');
    expect(text).toContain('[THEIRS: founder-b] #303 draft founder-a task/306-handed');
    expect(text).toContain('[THEIRS: founder-b] #310 claimed without a PR by founder-b');
    expect(text).toContain('[yours] #311 claimed without a PR by founder-a');
    expect(text).toContain('you are founder-a');
    expect(text).toContain('review only');
  });

  it('full: the same tags; no login, no tags and no hint', () => {
    const full = T.statusText(prs(), issues, { base: 'main', slug: 'o/r', login: 'founder-a', now });
    expect(full).toContain('[THEIRS: founder-b] #301 [draft] PR 301');
    expect(full).toContain('[yours] #302 [draft] PR 302');
    expect(full).toContain('[THEIRS: founder-b] #310 Founder B claim');
    const bare = T.statusText(prs(), issues, { base: 'main', slug: 'o/r', brief: true, now });
    expect(bare).not.toContain('THEIRS');
    expect(bare).not.toContain('[yours]');
    expect(bare).not.toContain('you are');
    expect(bare).toContain('  #301 draft founder-b task/300-inbox-retry');
  });

  it('the CLI fetches the signed-in login (data-mode fake: founder-a)', () => {
    const w = world('own-status');
    setData(w, { prs: [node({ number: 301, branch: 'task/300-inbox-retry', author: 'founder-b' })] });
    const r = task(w, w.clone, 'status', '--brief');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('[THEIRS: founder-b] #301 draft founder-b task/300-inbox-retry');
    expect(r.out).toContain('you are founder-a');
  });
});

// ---- the CLI on the stateful fake: alice owns issue 12, bob is the other founder -------------------
describe('task.mjs: another founder\'s branch is review-only', () => {
  it('checkpoint: refused for bob on alice\'s branch, nothing committed or pushed; alice checkpoints as before', () => {
    const w = aliceStarted('own-cp');
    const bob = bobOnHerBranch(w);
    const before = remoteTip(w);
    writeFileSync(path.join(bob, 'src', 'b.ts'), 'export const b = 2;\n');
    const r = taskAs(w, bob, BOB, 'checkpoint', 'bob edits');
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('alice');
    expect(r.out).toContain('release 12 --to bob');
    expect(r.out).toContain('--owner-ok');
    expect(remoteTip(w)).toBe(before);
    expect(git(bob, 'status', '--porcelain')).toContain('src/b.ts');
    writeFileSync(path.join(aliceWt(w), 'src', 'c.ts'), 'export const c = 3;\n');
    const mine = taskAs(w, aliceWt(w), ALICE, 'checkpoint', 'alice edits');
    expect(mine.status, mine.out).toBe(0);
    expect(remoteTip(w)).not.toBe(before);
  });

  it('finish: refused for bob, and the PR stays a draft', () => {
    const w = aliceStarted('own-finish');
    const bob = bobOnHerBranch(w);
    const r = taskAs(w, bob, BOB, 'finish');
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('alice');
    expect(ghState(w).prs[0].isDraft).toBe(true);
  });

  it('recover: READ-ONLY for bob with no "continue the task"; alice gets the usual next steps', () => {
    const w = aliceStarted('own-recover');
    const r = taskAs(w, freshClone(w, 'bob'), BOB, 'recover', '12');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('READ-ONLY');
    expect(r.out).toContain('alice');
    expect(r.out).not.toContain('continue the task');
    const a = taskAs(w, freshClone(w, 'alice2'), ALICE, 'recover', '12');
    expect(a.status, a.out).toBe(0);
    expect(a.out).not.toContain('READ-ONLY');
    expect(a.out).toContain('continue the task');
  });

  it('recover stops on a merged or closed PR: nothing to continue, no worktree', () => {
    const w = aliceStarted('own-merged');
    const st = ghState(w);
    st.prs[0].state = 'MERGED';
    writeFileSync(w.state!, JSON.stringify(st));
    const third = freshClone(w, 'third');
    const r = taskAs(w, third, ALICE, 'recover', '12');
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('MERGED');
    expect(r.out).toContain('nothing to continue');
    expect(existsSync(path.join(third, '.worktrees', '12-inbox-retry'))).toBe(false);
  });

  it('owner-check: exit 3 for bob (current branch or named), 0 for alice and for a branch with no issue', () => {
    const w = aliceStarted('own-check');
    const bob = bobOnHerBranch(w);
    const r = taskAs(w, bob, BOB, 'owner-check');
    expect(r.status, r.out).toBe(3);
    expect(r.out).toContain('alice');
    const main = freshClone(w, 'main-clone');
    expect(taskAs(w, main, BOB, 'owner-check', BRANCH).status).toBe(3);
    const a = taskAs(w, aliceWt(w), ALICE, 'owner-check');
    expect(a.status, a.out).toBe(0);
    expect(a.out).toContain('yours');
    expect(taskAs(w, main, BOB, 'owner-check', 'feature/no-issue').status).toBe(0);
  });

  it('handover: alice releases to bob (assignee bob, still in progress); bob may write; start --takeover continues her branch and PR', () => {
    const w = aliceStarted('own-handover');
    const r = taskAs(w, aliceWt(w), ALICE, 'release', '12', '--to', 'bob');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('handed over to bob');
    let st = ghState(w);
    expect(st.issues['12'].assignees).toEqual(['bob']);
    expect(st.issues['12'].labels).toContain('status:in-progress');
    expect(L.claimState(libComments(st)).live).toEqual([]);
    expect(taskAs(w, bobOnHerBranch(w), BOB, 'owner-check').status).toBe(0);
    expect(taskAs(w, aliceWt(w), ALICE, 'owner-check').status).toBe(3);
    const fresh = freshClone(w, 'bob2');
    const t = taskAs(w, fresh, BOB, 'start', '12', '--takeover');
    expect(t.status, t.out).toBe(0);
    st = ghState(w);
    expect(st.prs).toHaveLength(1);
    expect(st.prs[0].comments.at(-1)?.body).toContain('Handed over by alice');
    expect(st.issues['12'].assignees).toEqual(['bob']);
    expect(L.claimState(libComments(st)).winner?.login).toBe('bob');
    expect(git(path.join(fresh, '.worktrees', '12-inbox-retry'), 'branch', '--show-current')).toBe(BRANCH);
  });

  it('a handover to someone else does not let a third person take over', () => {
    const w = aliceStarted('own-handover-other');
    expect(taskAs(w, aliceWt(w), ALICE, 'release', '12', '--to', 'bob').status).toBe(0);
    const t = taskAs(w, freshClone(w, 'carol'), { DEVFLOW_FAKE_GH_LOGIN: 'carol' }, 'start', '12', '--takeover');
    expect(t.status, t.out).not.toBe(0);
    expect(L.claimState(libComments(ghState(w))).claims.filter((c) => c.login === 'carol')).toEqual([]);
  });

  it('start warns, without blocking, when the issue is assigned to someone else but not in progress', () => {
    const w = stateful(world('own-start-warn'));
    // the stateful fake seeds issue 14 from this on first read
    setData(w, { issue: { number: 14, title: 'Sold page', state: 'OPEN', assignees: [{ login: 'alice' }], labels: [], url: 'u' } });
    const r = taskAs(w, w.clone, BOB, 'start', '14');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('assigned to alice');
  });

  it('--owner-ok: bob checkpoints alice\'s branch when the owner said so, and the quote lands on the PR', () => {
    const w = aliceStarted('own-ok');
    const bob = bobOnHerBranch(w);
    writeFileSync(path.join(bob, 'src', 'b.ts'), 'export const b = 2;\n');
    const r = taskAs(w, bob, BOB, 'checkpoint', 'bob fixes the typo', '--owner-ok', 'Founder A said bob may fix the typo');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('pushed');
    expect(git(w.remote, 'log', '-1', '--format=%s', `refs/heads/${BRANCH}`)).toContain('bob fixes the typo');
    const comments = ghState(w).prs[0].comments.map((c) => c.body);
    expect(comments.some((b) => b.includes('Founder A said bob may fix the typo') && b.includes('bob'))).toBe(true);
  });

  it('fails open when GitHub cannot say (data-mode fake has no issue endpoints); an open PR by someone else on the branch still refuses', () => {
    const w = world('own-data');
    git(w.clone, 'checkout', '-q', '-b', 'task/40-thing');
    writeFileSync(path.join(w.clone, 'src', 'b.ts'), 'export const b = 2;\n');
    setData(w, { prList: [{ number: 41, headRefName: 'task/99-other', author: { login: 'founder-b' } }] });
    const ok = task(w, w.clone, 'checkpoint', 'mine');
    expect(ok.status, ok.out).toBe(0);
    writeFileSync(path.join(w.clone, 'src', 'b.ts'), 'export const b = 3;\n');
    setData(w, { prList: [{ number: 41, headRefName: 'task/40-thing', author: { login: 'founder-b' } }] });
    const no = task(w, w.clone, 'checkpoint', 'mine again');
    expect(no.status, no.out).toBe(1);
    expect(no.out).toContain('founder-b');
  });
});

// ---- the pre-push hook asks task.mjs owner-check for task/* branches --------------------------------
describe('pre-push hook: task/* pushes go through task.mjs owner-check', () => {
  function hookRepo(stub: string) {
    const base = scratch('own-hook');
    const remote = path.join(base, 'remote.git');
    const repo = path.join(base, 'repo');
    git(base, 'init', '-q', '--bare', remote);
    git(base, 'clone', '-q', remote, repo);
    mkdirSync(path.join(repo, 'scripts', 'dev'), { recursive: true });
    writeFileSync(path.join(repo, 'scripts', 'dev', 'task.mjs'), stub);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'stub');
    const hook = path.join(git(repo, 'rev-parse', '--absolute-git-dir'), 'hooks', 'pre-push');
    copyFileSync(HOOK_SOURCE, hook);
    chmodSync(hook, 0o755);
    git(repo, 'checkout', '-q', '-b', 'task/7-x');
    return repo;
  }
  const push = (repo: string, env: Record<string, string> = {}) => {
    const e: Record<string, string | undefined> = { ...process.env, ...GIT_ENV, ...env };
    if (!env.DEVFLOW_OWNER_CHECKED) delete e.DEVFLOW_OWNER_CHECKED;
    const r = spawnSync('git', ['push', '-q', 'origin', 'task/7-x'], { cwd: repo, encoding: 'utf8', env: e });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  // owner-check answers 3 for someone else's branch (and logs the branch it was asked about).
  const THEIRS = `if (process.argv[2] === 'owner-check') { process.stderr.write('[owner-check] ' + process.argv[3] + " is founder-b's\\n"); process.exit(3); }\nprocess.exit(0);\n`;

  it('refuses when owner-check says theirs (exit 3); DEVFLOW_OWNER_CHECKED=1 (task.mjs already checked) skips it', () => {
    const repo = hookRepo(THEIRS);
    const r = push(repo);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain("task/7-x is founder-b's");
    expect(r.out).toContain('[pre-push] Refused');
    const ok = push(repo, { DEVFLOW_OWNER_CHECKED: '1' });
    expect(ok.status, ok.out).toBe(0);
  });

  it('pushes when owner-check fails for any other reason (an older task.mjs without owner-check exits 1)', () => {
    const repo = hookRepo(`process.stderr.write('usage\\n'); process.exit(1);\n`);
    const r = push(repo);
    expect(r.status, r.out).toBe(0);
  });
});
