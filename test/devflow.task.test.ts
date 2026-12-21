import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * scripts/dev/task.mjs and its pure logic (scripts/dev/devflow-lib.mjs). The pure functions get fixtures; the CLI runs
 * as a real child process against scratch clones of a local bare remote, with test/fixtures/devflow/fake-gh.mjs in
 * place of the GitHub CLI. No network. Scratch folders are named meta-lister-* so test/setup/temp-cleanup.ts removes them.
 */
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TASK = path.join(ROOT, 'scripts', 'dev', 'task.mjs');
const LIB = path.join(ROOT, 'scripts', 'dev', 'devflow-lib.mjs');
const FAKE_GH = path.join(ROOT, 'test', 'fixtures', 'devflow', 'fake-gh.mjs');

type File = { path: string; change: string };
type Scope = { found: boolean; subsystems: string[]; paths: string[]; interfaces: string[]; migrations: string[] };
type Report = { blocking: string[]; warnings: string[]; notes: string[]; code: number };
type Pr = { number: number; branch: string; author?: string; title?: string; issues: number[]; files: File[]; scope: Scope };
type Lib = {
  parseScope(body: string): Scope;
  renderScope(s: Partial<Scope>): string;
  withScope(body: string, s: Partial<Scope>): string;
  globToRegExp(g: string): RegExp;
  matchesAny(p: string, globs: string[]): boolean;
  subsystemsFor(paths: string[]): Set<string>;
  interfacesFor(paths: string[]): Map<string, string[]>;
  slugify(t: string, max?: number): string;
  branchFor(n: number, slug: string): string;
  worktreeNameFor(b: string): string;
  issueFromBranch(b: string): number | null;
  issuesClosedBy(body: string): number[];
  withoutClosingKeywords(t: string): string;
  specMessage(o: { issue: number; title: string; scope: Partial<Scope>; base: string; baseSha: string; login?: string; host?: string }): string;
  prBody(o: { issue: number; title: string; scope: Partial<Scope>; base: string; baseSha: string; login?: string; host?: string }): string;
  prTitle(o: { issue: number; title: string }): string;
  findMigrationDirs(paths: string[]): string[];
  duplicateMigrationNumbers(paths: string[]): { dir: string; number: number; files: string[] }[];
  overlapReport(mine: Omit<Pr, 'number' | 'issues'> & { issue: number | null }, others: Pr[], o?: { basePaths?: string[] }): Report;
  filesFromNameStatus(t: string): File[];
  filesFromPorcelain(t: string): File[];
  pathsToStage(t: string): string[];
  secretFileReason(p: string): string | null;
  secretFindings(t: string): { name: string; line: number }[];
  addedLinesByFile(diff: string): Record<string, string>;
  staleItems(o: { prs: { number: number; branch: string; issues: number[]; lastPush: string }[]; issues: { number: number; updatedAt: string }[]; now: number; hours?: number }): { prs: { number: number; idle: string; takeover: boolean }[]; issues: { number: number }[] };
  targetedTests(changed: string[], tests: string[], read: (f: string) => string, max?: number): { files: string[]; dropped: string[] };
  fmtAge(ms: number): string;
  ciLabel(s: string | undefined): string;
  LABELS: [string, string, string][];
  claimBody(o: { issue: number; nonce: string; login: string; host: string; kind?: string; supersedes?: number | null; beat?: string | null }): string;
  releaseBody(o: { claim: number; nonce: string; login: string; reason?: string }): string;
  claimState(c: Comment[]): { claims: Claim[]; live: Claim[]; winner: Claim | null };
  claimIdleMs(c: Claim | null, o?: { lastPush?: string | null; now?: number }): number;
  claimIssue(gh: GhRun, o: { slug: string; issue: number; login: string; host: string; nonce: string; kind?: string; settleMs?: number; assign?: boolean }):
    { won: boolean; claim: { id: number; nonce: string }; winner: Claim | null };
  releaseClaim(gh: GhRun, o: { slug: string; issue: number; claim: { id: number; nonce: string }; login: string; reason?: string }): { state: { live: Claim[] }; edited: boolean };
  verifyClaim(gh: GhRun, o: { slug: string; issue: number; claim: { id: number } }): { mine: boolean; winner: Claim | null };
  postComment(gh: GhRun, slug: string, issue: number, body: string): { id: number };
  heartbeatClaim(gh: GhRun, o: { slug: string; issue: number; claim: Claim & { nonce: string | null }; at?: string }): void;
  labelAddedBy(gh: GhRun, slug: string, issue: number, label: string): string | null;
  runnerTaskFromIssue(i: { number: number; title: string; body: string }): { task: Record<string, unknown>; scope: Omit<Scope, 'found'>; slug: string; problems: string[] };
};
type Comment = { id: number; author: string | null; body: string; createdAt: string | null; updatedAt: string | null };
type Claim = { id: number; login: string | null; host: string | null; kind: string; supersedes: number | null; beat: string | null; live: boolean; deadWhy: string | null };
type GhRun = (args: string[], opts?: { input?: string; timeout?: number }) => { code: number; out: string; err: string };
let L: Lib;
beforeAll(async () => { L = (await import(pathToFileURL(LIB).href)) as Lib; });

const scope = (body: string) => L.parseScope(`## Scope\n${body}`);
// GitHub closes an issue when a commit that reaches main has a closing keyword right before a reference to it (#430):
// the keyword, an optional colon and spaces, then #N, owner/repo#N or the issue's URL.
const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[\s:]*(?:(?:[\w.-]+\/[\w.-]+)?#\d|https?:\/\/github\.com\/)/i;
const pr = (number: number, branch: string, files: [string, string][], scopeBody = '', issues: number[] = []): Pr =>
  ({ number, branch, author: 'founder-b', issues, files: files.map(([p, c]) => ({ path: p, change: c })), scope: scopeBody ? scope(scopeBody) : L.parseScope('') });

describe('devflow-lib: Scope block, names and globs', () => {
  it('parses the contract Scope block, dropping notes, none and tbd', () => {
    const s = L.parseScope([
      'Closes #12', '', '## Scope',
      'subsystems: worker, cloud',
      'paths: src/worker/inbox/**, test/worker.inbox*.test.ts',
      'interfaces: src/shared/envelope.ts — coordinated in #123',
      'migrations: none            (or: 0043_add_x.sql)',
      '', '## Verification', 'paths: not/this.ts',
    ].join('\n'));
    expect(s).toMatchObject({ found: true, subsystems: ['worker', 'cloud'], paths: ['src/worker/inbox/**', 'test/worker.inbox*.test.ts'],
      interfaces: ['src/shared/envelope.ts'], migrations: [] });
    expect(L.parseScope('## Scope\n```\nsubsystems: tbd\npaths: `docs/a.md`\nmigrations: 0047_add_x.ts\n```').paths).toEqual(['docs/a.md']);
    expect(L.parseScope('## Scope\nmigrations: 0047_add_x.ts').migrations).toEqual(['0047_add_x.ts']);
    expect(L.parseScope('no block here').found).toBe(false);
  });

  it('renders and replaces the Scope block', () => {
    const block = L.renderScope({ subsystems: ['devflow'], paths: ['scripts/dev/**'] });
    expect(block).toBe('## Scope\nsubsystems: devflow\npaths: scripts/dev/**\ninterfaces: none\nmigrations: none');
    const body = L.withScope('Closes #1\n\n## Scope\nsubsystems: tbd\npaths: tbd\n\n## Status\nok', { subsystems: ['cloud'], paths: ['src/cloud/x.ts'] });
    expect(body).toContain('subsystems: cloud\npaths: src/cloud/x.ts');
    expect(body).toContain('## Status\nok');
    expect(L.parseScope(body).paths).toEqual(['src/cloud/x.ts']);
  });

  it('matches globs, subsystems and shared interfaces', () => {
    expect(L.matchesAny('src/worker/inbox/a.ts', ['src/worker/**'])).toBe(true);
    expect(L.matchesAny('src/workers/a.ts', ['src/worker/**'])).toBe(false);
    expect(L.matchesAny('test/worker.inbox-retry.test.ts', ['test/worker.inbox*.test.ts'])).toBe(true);
    expect(L.matchesAny('src/cloud/migrations/0047_x.ts', ['**/migrations/**'])).toBe(true);
    expect(L.matchesAny('docs/a/b.md', ['docs'])).toBe(true);
    expect([...L.subsystemsFor(['src/cloud/server.ts', 'test/worker.x.test.ts', '.claude/hooks/guard.mjs', 'ops/release/pins.json'])].sort())
      .toEqual(['cloud', 'devflow', 'extension', 'ops', 'worker']);
    expect([...L.interfacesFor(['src/shared/envelope.ts', 'package-lock.json', 'src/cloud/migrations/0047_x.ts', 'src/cloud/a.ts']).keys()].sort())
      .toEqual(['migrations', 'package.json', 'src/shared']);
  });

  it('names branches, worktrees and issues the contract way', () => {
    expect(L.slugify('Inbox: retry a failed reply (D70)!')).toBe('inbox-retry-a-failed-reply-d70');
    expect(L.slugify('x'.repeat(60)).length).toBeLessThanOrEqual(40);
    expect(L.branchFor(12, 'inbox-retry')).toBe('task/12-inbox-retry');
    expect(L.worktreeNameFor('task/12-inbox-retry')).toBe('12-inbox-retry');
    expect(L.issueFromBranch('task/12-inbox-retry')).toBe(12);
    expect(L.issueFromBranch('consolidation/harness')).toBeNull();
    expect(L.issuesClosedBy('Closes #12, fixes #13 and Resolves: #14; see #15')).toEqual([12, 13, 14]);
  });

  it('a commit message the workflow writes never closes an issue; the PR body does (#430)', () => {
    const t = 'Fixes #12: retry; closes: #13, Resolved o/r#14, fix https://github.com/o/r/issues/15, prefix #16, see #17';
    const safe = L.withoutClosingKeywords(t);
    expect(safe).toBe('Fixes issue #12: retry; closes: issue #13, Resolved issue o/r#14, fix issue https://github.com/o/r/issues/15, prefix #16, see #17');
    expect(safe).not.toMatch(CLOSING);
    expect(L.issuesClosedBy(safe)).toEqual([]);
    expect(L.withoutClosingKeywords(safe)).toBe(safe);
    const facts = { issue: 12, title: 'Fixes #7: retry a failed reply', scope: { subsystems: ['worker'] }, base: 'main', baseSha: 'abcdef1234567890', login: 'founder-a', host: 'pc' };
    const spec = L.specMessage(facts);
    expect(spec.split('\n')[0]).toBe('spec(#12): Fixes issue #7: retry a failed reply');
    expect(spec).toContain('\nIssue: #12\n');
    expect(spec).not.toMatch(CLOSING);
    // The PR body keeps the closing keyword: a PR that is only part of the issue edits its body.
    expect(L.prBody(facts).split('\n')[0]).toBe('Closes #12');
    // The PR title becomes the body of the merge commit on main.
    expect(L.prTitle(facts)).toBe('Fixes issue #7: retry a failed reply (#12)');
  });

  it('every contract label is defined once', () => {
    const names = L.LABELS.map(([n]) => n);
    expect(new Set(names).size).toBe(names.length);
    for (const n of ['status:in-progress', 'status:blocked', 'status:needs-review', 'type:backlog', 'type:follow-up', 'type:owner-decision',
      'subsystem:cloud', 'subsystem:devflow', 'production-critical', 'runner', 'rehearsal', 'full-ci']) expect(names).toContain(n);
  });
});

describe('devflow-lib: overlap between this branch and other open PRs', () => {
  const base = ['src/cloud/migrations/0001_init.ts', 'src/cloud/migrations/0046_vehicle_omit_photos.ts', 'src/cloud/server.ts', 'package.json'];
  const mine = (files: [string, string][], scopeBody = '', issue: number | null = 12) =>
    ({ issue, branch: `task/${issue}-x`, files: files.map(([p, c]) => ({ path: p, change: c })), scope: scopeBody ? scope(scopeBody) : L.parseScope('') });

  it('is clear when nothing is shared (exit 0)', () => {
    const r = L.overlapReport(mine([['src/worker/inbox/a.ts', 'MODIFIED']]), [pr(20, 'task/19-y', [['docs/ops/x.md', 'MODIFIED']])], { basePaths: base });
    expect(r).toMatchObject({ blocking: [], warnings: [], code: 0 });
  });

  it('notes the same subsystem without warning, and warns on the same file (exit 1)', () => {
    const sub = L.overlapReport(mine([['src/worker/inbox/a.ts', 'MODIFIED']]), [pr(20, 'task/19-y', [['src/worker/net/b.ts', 'MODIFIED']])]);
    expect(sub.code).toBe(0);
    expect(sub.notes[0]).toContain('same subsystem as #20 (task/19-y, founder-b): worker');
    const same = L.overlapReport(mine([['src/worker/inbox/a.ts', 'MODIFIED']]), [pr(20, 'task/19-y', [['src/worker/inbox/a.ts', 'MODIFIED']])]);
    expect(same.code).toBe(1);
    expect(same.warnings[0]).toBe('same files as #20 (task/19-y, founder-b): src/worker/inbox/a.ts');
  });

  it('warns when a file falls in the other PR\'s declared paths, or the declared paths overlap', () => {
    const r = L.overlapReport(mine([['src/worker/inbox/a.ts', 'MODIFIED']], 'paths: src/worker/inbox/**'),
      [pr(20, 'task/19-y', [], 'subsystems: worker\npaths: src/worker/**')]);
    expect(r.code).toBe(1);
    expect(r.warnings.join('\n')).toContain('declared scope overlaps #20');
    expect(r.warnings.join('\n')).toContain('src/worker/inbox/a.ts (in their paths)');
  });

  it('warns on a shared interface both touch, and on one this branch changes without naming it', () => {
    const r = L.overlapReport(mine([['src/shared/envelope.ts', 'MODIFIED']]), [pr(20, 'task/19-y', [['src/shared/types.ts', 'MODIFIED']])]);
    expect(r.warnings.some((w) => w.includes('both touch the shared interface src/shared'))).toBe(true);
    expect(r.warnings.some((w) => w.includes("the Scope block's interfaces: line does not name it"))).toBe(true);
    const named = L.overlapReport(mine([['src/shared/envelope.ts', 'MODIFIED']], 'interfaces: src/shared/envelope.ts — coordinated in #20'), []);
    expect(named.code).toBe(0);
  });

  it('blocks a second claim of the same issue (exit 2)', () => {
    const byBody = L.overlapReport(mine([], '', 12), [pr(20, 'task/99-other-name', [], '', [12])]);
    expect(byBody.code).toBe(2);
    expect(byBody.blocking[0]).toBe('issue #12 is already claimed by #20 (task/99-other-name, founder-b)');
    expect(L.overlapReport(mine([], '', 12), [pr(21, 'task/12-same', [])]).code).toBe(2);
  });

  it('blocks migration-number collisions with another PR, its declared number, and the base (exit 2)', () => {
    const add = (n: string): [string, string] => [`src/cloud/migrations/${n}`, 'ADDED'];
    const other = L.overlapReport(mine([add('0047_add_x.ts')], 'migrations: 0047_add_x.ts'), [pr(20, 'task/19-y', [add('0047_add_y.ts')])], { basePaths: base });
    expect(other.code).toBe(2);
    expect(other.blocking[0]).toContain('migration number 47 is also added by #20');
    const declared = L.overlapReport(mine([add('0047_add_x.ts')]), [pr(20, 'task/19-y', [], 'migrations: 0047_add_y.ts')], { basePaths: base });
    expect(declared.blocking[0]).toContain('migration number 47 is declared by #20');
    const onBase = L.overlapReport(mine([add('0046_again.ts')]), [], { basePaths: base });
    expect(onBase.blocking[0]).toContain('already used on the base by src/cloud/migrations/0046_vehicle_omit_photos.ts');
    const declaredOnly = L.overlapReport(mine([], 'migrations: 0048_z.ts'), [pr(20, 'task/19-y', [add('0048_y.ts')])], { basePaths: base });
    expect(declaredOnly.code).toBe(2);
    // Same number in a different migrations folder, or a modified (not added) migration: no collision.
    const elsewhere = L.overlapReport(mine([['ai-training/migrations/0047_t.ts', 'ADDED']]), [pr(20, 'task/19-y', [add('0047_add_y.ts')])], { basePaths: base });
    expect(elsewhere.blocking).toEqual([]);
    const modified = L.overlapReport(mine([['src/cloud/migrations/0046_vehicle_omit_photos.ts', 'MODIFIED']]), [], { basePaths: base });
    expect(modified.blocking).toEqual([]);
  });

  it('reads git name-status and porcelain lines as file changes', () => {
    expect(L.filesFromNameStatus('A\tsrc/a.ts\nM\tsrc/b.ts\nD\tsrc/c.ts\nR100\told.ts\tnew.ts')).toEqual([
      { path: 'src/a.ts', change: 'ADDED' }, { path: 'src/b.ts', change: 'MODIFIED' }, { path: 'src/c.ts', change: 'DELETED' }, { path: 'new.ts', change: 'ADDED' }]);
    expect(L.filesFromPorcelain(' M src/b.ts\n?? src/cloud/migrations/0047_x.ts\nA  src/n.ts\n D gone.ts')).toEqual([
      { path: 'src/b.ts', change: 'MODIFIED' }, { path: 'src/cloud/migrations/0047_x.ts', change: 'ADDED' }, { path: 'src/n.ts', change: 'ADDED' }, { path: 'gone.ts', change: 'DELETED' }]);
  });

  it('stages every changed path except a deletion git rm already staged (#346)', () => {
    // 'D  ' is in neither the index nor the working tree, so `git add -A -- <path>` refuses it. ' D' (plain rm) is still
    // in the index and stages fine. A path removed with git rm and created again shows as 'D ' plus '??': it is staged.
    expect(L.pathsToStage(' M src/b.ts\nD  rm.ts\n D gone.ts\nD  again.ts\n?? again.ts\n?? "new file.ts"\nR  old.ts -> moved.ts')).toEqual([
      'src/b.ts', 'gone.ts', 'again.ts', 'new file.ts', 'moved.ts']);
    expect(L.pathsToStage('D  only.ts')).toEqual([]);
  });
});

describe('devflow-lib: secrets, staleness, targeted tests', () => {
  // Built at run time so this file holds no secret-shaped literal.
  const fakeGithub = ['gh', 'p_', 'A1b2C3d4'.repeat(5)].join('');
  const fakeKeyHeader = ['-----BEGIN', 'OPENSSH PRIVATE', 'KEY-----'].join(' ');

  it('refuses secret-looking file names, allowing .env.example', () => {
    for (const p of ['.env', 'ops/.env.production', 'deploy/server.pem', 'id_ed25519', 'certs/x.key', 'credentials.json', '.dreidas-secrets/a.txt', 'secrets.env', 'evidence/storage-state.json']) {
      expect(L.secretFileReason(p), p).not.toBeNull();
    }
    for (const p of ['.env.example', 'src/env.ts', 'docs/keys.md', 'src/cloud/secrets-scrub.ts']) expect(L.secretFileReason(p), p).toBeNull();
  });

  it('finds secret patterns without returning the secret, and ignores placeholders', () => {
    const hits = L.secretFindings(['const a = 1;', `token = "${fakeGithub}"`, fakeKeyHeader, 'OPENAI_API_KEY=sk-thisisnotreal1234567890', 'GHL_TOKEN=$GHL_TOKEN', 'PASSWORD=<set-me>'].join('\n'));
    expect(hits.map((h) => [h.name, h.line])).toEqual([['GitHub token', 2], ['private key', 3], ['secret assignment', 4]]);
    expect(JSON.stringify(hits)).not.toContain(fakeGithub);
    const diff = ['diff --git a/x.ts b/x.ts', '--- a/x.ts', '+++ b/x.ts', '@@ -1 +1,2 @@', '-old', `+new ${fakeGithub}`, '+more'].join('\n');
    expect(L.addedLinesByFile(diff)).toEqual({ 'x.ts': `new ${fakeGithub}\nmore\n` });
  });

  it('lists PRs with no push for 24 h (72 h: may be taken over) and claims with no PR after 2 h', () => {
    const now = Date.parse('2026-12-04T20:00:00Z');
    const h = (n: number) => new Date(now - n * 3600_000).toISOString();
    const r = L.staleItems({ now, prs: [
      { number: 20, branch: 'task/19-a', issues: [19], lastPush: h(30) },
      { number: 21, branch: 'task/18-b', issues: [18], lastPush: h(80) },
      { number: 22, branch: 'task/17-c', issues: [17], lastPush: h(1) },
    ], issues: [{ number: 19, updatedAt: h(5) }, { number: 30, updatedAt: h(3) }, { number: 31, updatedAt: h(1) }] });
    expect(r.prs.map((p) => [p.number, p.idle, p.takeover])).toEqual([[20, '30h', false], [21, '3d', true]]);
    expect(r.issues.map((i) => i.number)).toEqual([30]);
    expect(L.fmtAge(90 * 60_000)).toBe('1h30m');
    expect(L.ciLabel('FAILURE')).toBe('fail');
    expect(L.ciLabel(undefined)).toBe('none');
  });

  it('picks the changed test files and the tests that name a changed source file', () => {
    const tests = ['test/cloud.server.test.ts', 'test/devflow.hooks.test.ts', 'test/worker.inbox.test.ts'];
    const text: Record<string, string> = {
      'test/cloud.server.test.ts': "import { start } from '../src/cloud/server.js';",
      'test/devflow.hooks.test.ts': "const GUARD = path.join(HOOKS, 'guard.mjs');",
      'test/worker.inbox.test.ts': "import '../src/worker/inbox.js';",
    };
    const r = L.targetedTests(['src/cloud/server.ts', '.claude/hooks/guard.mjs', 'test/worker.inbox.test.ts', 'docs/x.md'], tests, (f) => text[f]);
    expect(r.files).toEqual(['test/cloud.server.test.ts', 'test/devflow.hooks.test.ts', 'test/worker.inbox.test.ts']);
    expect(L.targetedTests(['docs/x.md'], tests, (f) => text[f]).files).toEqual([]);
    expect(L.targetedTests(['src/cloud/server.ts', '.claude/hooks/guard.mjs'], tests, (f) => text[f], 1)).toEqual({ files: ['test/cloud.server.test.ts'], dropped: ['test/devflow.hooks.test.ts'] });
  });
});

// ---- the CLI, on scratch clones of a local bare remote -------------------------------------------
const scratch = (tag: string) => mkdtempSync(path.join(tmpdir(), `meta-lister-devflow-${tag}-`));
const GIT_ENV = { GIT_AUTHOR_NAME: 'devflow-test', GIT_AUTHOR_EMAIL: 'devflow@test.invalid', GIT_COMMITTER_NAME: 'devflow-test', GIT_COMMITTER_EMAIL: 'devflow@test.invalid' };
function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

type World = { base: string; remote: string; clone: string; data: string; log: string; state?: string };
function world(tag: string, files: Record<string, string> = {}): World {
  const base = scratch(tag);
  const remote = path.join(base, 'remote.git');
  const seed = path.join(base, 'seed');
  git(base, 'init', '-q', '--bare', remote);
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(base, 'clone', '-q', remote, seed);
  git(seed, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const all = { '.github/devflow.json': '{"base":"main"}\n', 'src/cloud/migrations/0001_init.ts': 'export {}\n', 'src/a.ts': 'export const a = 1;\n', '.gitignore': '.worktrees/\n', ...files };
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
/** A world whose fake gh keeps one shared, mutable GitHub in gh-state.json (issues, comments, PRs). */
const stateful = (w: World): World => ({ ...w, state: path.join(w.base, 'gh-state.json') });
function taskEnv(w: World, extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env, ...GIT_ENV, DEVFLOW_FAKE_GH: FAKE_GH, DEVFLOW_FAKE_GH_DATA: w.data, DEVFLOW_FAKE_GH_LOG: w.log,
    DEVFLOW_REPO: 'o/r', DEVFLOW_CLAIM_SETTLE_MS: '50', ...(w.state ? { DEVFLOW_FAKE_GH_STATE: w.state } : {}), ...extra };
  delete env.DREIDAS_BASE;
  delete env.DEVFLOW_NOW;
  if (!extra.DEVFLOW_FAKE_GH_LOGIN) delete env.DEVFLOW_FAKE_GH_LOGIN;
  if (extra.DEVFLOW_NOW) env.DEVFLOW_NOW = extra.DEVFLOW_NOW;
  return env;
}
function taskAs(w: World, cwd: string, extra: Record<string, string>, ...args: string[]) {
  const r = spawnSync(process.execPath, [TASK, ...args], { cwd, encoding: 'utf8', env: taskEnv(w, extra), timeout: 60_000 });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}
const task = (w: World, cwd: string, ...args: string[]) => taskAs(w, cwd, {}, ...args);
/** The same, as a child process that runs alongside others (the claim race). */
function taskAsync(w: World, cwd: string, extra: Record<string, string>, ...args: string[]): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [TASK, ...args], { cwd, env: taskEnv(w, extra) });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => c.kill(), 90_000);
    c.on('close', (status) => { clearTimeout(timer); resolve({ status, out }); });
  });
}
type GhState = {
  issues: Record<string, { number: number; labels: string[]; assignees: string[]; events: { event: string; actor: { login: string }; label?: { name: string } }[] }>;
  comments: { id: number; issue: number; user: string; body: string; created_at: string; updated_at: string }[];
  prs: { number: number; headRefName: string; author: string; state: string; isDraft: boolean; body: string; comments: { body: string }[] }[];
};
const ghState = (w: World) => JSON.parse(readFileSync(w.state!, 'utf8')) as GhState;
const libComments = (st: GhState): Comment[] => st.comments.map((c) => ({ id: c.id, author: c.user, body: c.body, createdAt: c.created_at, updatedAt: c.updated_at }));
/** A gh runner for devflow-lib that runs the stateful fake as `login`. */
const fakeGh = (state: string, login: string): GhRun => (args, opts = {}) => {
  const r = spawnSync(process.execPath, [FAKE_GH, ...args], { encoding: 'utf8', input: opts.input ?? '',
    env: { ...process.env, DEVFLOW_FAKE_GH_STATE: state, DEVFLOW_FAKE_GH_LOGIN: login, DEVFLOW_FAKE_GH_DATA: '', DEVFLOW_FAKE_GH_LOG: '', DEVFLOW_FAKE_GH_BARRIER: '' } });
  return { code: r.status ?? 1, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const ghCalls = (w: World) => (existsSync(w.log) ? readFileSync(w.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { args: string[]; body?: string }) : []);
const node = (o: { number: number; branch: string; body?: string; author?: string; files?: [string, string][]; lastPush?: string; draft?: boolean }) => ({
  number: o.number, title: `PR ${o.number}`, url: `https://github.com/o/r/pull/${o.number}`, isDraft: o.draft ?? true, headRefName: o.branch, baseRefName: 'main',
  updatedAt: o.lastPush ?? new Date().toISOString(), body: o.body ?? '', author: { login: o.author ?? 'founder-b' }, labels: { nodes: [{ name: 'status:in-progress' }] },
  commits: { nodes: [{ commit: { oid: 'abc', committedDate: o.lastPush ?? new Date().toISOString(), statusCheckRollup: { state: 'SUCCESS' } } }] },
  files: { totalCount: (o.files ?? []).length, nodes: (o.files ?? []).map(([p, c]) => ({ path: p, changeType: c })) },
});
const setData = (w: World, d: Record<string, unknown>) => writeFileSync(w.data, JSON.stringify({ login: 'founder-a', prs: [], issues: [], ...d }));

describe('task.mjs checkpoint and sync (real git, local remote)', () => {
  it('refuses on main, the base, the legacy branch and a detached HEAD', () => {
    const w = world('cp-refuse');
    expect(task(w, w.clone, 'checkpoint').out).toContain('checkpoint refused on main');
    git(w.clone, 'checkout', '-q', '-b', 'dev/m0-lean-slice');
    expect(task(w, w.clone, 'checkpoint').status).toBe(1);
    git(w.clone, 'checkout', '-q', '--detach');
    expect(task(w, w.clone, 'checkpoint').out).toContain('HEAD is detached');
  });

  it('commits everything as wip(#N): checkpoint — <summary> and pushes the task branch', () => {
    const w = world('cp-ok');
    git(w.clone, 'checkout', '-q', '-b', 'task/12-x');
    writeFileSync(path.join(w.clone, 'src', 'a.ts'), 'export const a = 2;\n');
    writeFileSync(path.join(w.clone, 'src', 'new file.ts'), 'export const b = 1;\n');
    const r = task(w, w.clone, 'checkpoint', 'first pass');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('committed');
    expect(r.out).toContain('pushed to origin/task/12-x');
    expect(git(w.clone, 'log', '-1', '--format=%s')).toBe('wip(#12): checkpoint — first pass');
    // A summary with a closing keyword would close that issue when the branch merges (#430).
    writeFileSync(path.join(w.clone, 'src', 'a.ts'), 'export const a = 3;\n');
    expect(task(w, w.clone, 'checkpoint', 'fixes #7 parser').status).toBe(0);
    expect(git(w.clone, 'log', '-1', '--format=%s')).toBe('wip(#12): checkpoint — fixes issue #7 parser');
    expect(git(w.remote, 'rev-parse', 'task/12-x')).toBe(git(w.clone, 'rev-parse', 'HEAD'));
    expect(git(w.clone, 'status', '--porcelain')).toBe('');
    expect(task(w, w.clone, 'checkpoint').out).toContain('nothing to commit or push');
  });

  it('commits a git rm deletion along with the other changes (#346)', () => {
    const w = world('cp-rm', { 'src/old.ts': 'export const old = 1;\n' });
    git(w.clone, 'checkout', '-q', '-b', 'task/14-rm');
    git(w.clone, 'rm', '-q', 'src/old.ts');
    writeFileSync(path.join(w.clone, 'src', 'a.ts'), 'export const a = 3;\n');
    const r = task(w, w.clone, 'checkpoint', 'drop old');
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain('did not match any files');
    expect(git(w.clone, 'show', '--name-status', '--format=', 'HEAD').split('\n').sort()).toEqual(['D\tsrc/old.ts', 'M\tsrc/a.ts']);
    expect(git(w.clone, 'status', '--porcelain')).toBe('');
    expect(git(w.remote, 'rev-parse', 'task/14-rm')).toBe(git(w.clone, 'rev-parse', 'HEAD'));
  });

  it('refuses secret files and secret patterns, committing nothing', () => {
    const w = world('cp-secret');
    git(w.clone, 'checkout', '-q', '-b', 'task/13-y');
    writeFileSync(path.join(w.clone, '.env'), 'X=1\n');
    let r = task(w, w.clone, 'checkpoint');
    expect(r.status).toBe(1);
    expect(r.out).toContain('.env: an .env file');
    spawnSync(process.execPath, ['-e', "require('fs').unlinkSync('.env')"], { cwd: w.clone });
    writeFileSync(path.join(w.clone, 'src', 'a.ts'), `export const k = "${['gh', 'p_', 'Z9y8X7w6'.repeat(5)].join('')}";\n`);
    r = task(w, w.clone, 'checkpoint');
    expect(r.status).toBe(1);
    expect(r.out).toContain('src/a.ts: looks like a GitHub token');
    expect(r.out).not.toContain('Z9y8X7w6');
    expect(git(w.clone, 'log', '-1', '--format=%s')).toBe('seed');
  });

  it('sync merges origin/main into the branch (a merge commit, no rebase), refuses a dirty tree, reports conflicts', () => {
    const w = world('sync');
    git(w.clone, 'checkout', '-q', '-b', 'task/14-z');
    writeFileSync(path.join(w.clone, 'src', 'mine.ts'), 'export {}\n');
    git(w.clone, 'add', '-A');
    git(w.clone, 'commit', '-q', '-m', 'mine');
    const other = path.join(w.base, 'other');
    git(w.base, 'clone', '-q', w.remote, other);
    writeFileSync(path.join(other, 'src', 'theirs.ts'), 'export {}\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-q', '-m', 'theirs');
    git(other, 'push', '-q', 'origin', 'main');
    writeFileSync(path.join(w.clone, 'src', 'mine.ts'), 'export const dirty = 1;\n');
    expect(task(w, w.clone, 'sync').out).toContain('uncommitted changes');
    git(w.clone, 'checkout', '-q', '--', 'src/mine.ts');
    const ok = task(w, w.clone, 'sync');
    expect(ok.status, ok.out).toBe(0);
    expect(ok.out).toContain('merged 1 commit(s) from origin/main');
    expect(git(w.clone, 'log', '-1', '--format=%p').split(' ')).toHaveLength(2);
    // a conflict
    writeFileSync(path.join(other, 'src', 'a.ts'), 'export const a = "theirs";\n');
    git(other, 'commit', '-q', '-am', 'theirs a');
    git(other, 'push', '-q', 'origin', 'main');
    writeFileSync(path.join(w.clone, 'src', 'a.ts'), 'export const a = "mine";\n');
    git(w.clone, 'commit', '-q', '-am', 'mine a');
    const clash = task(w, w.clone, 'sync');
    expect(clash.status).toBe(1);
    expect(clash.out).toContain('1 conflict(s)');
    expect(clash.out).toContain('src/a.ts');
    expect(task(w, w.clone, 'checkpoint').out).toContain('a merge is in progress');
  });
});

describe('task.mjs with GitHub answers from the fake gh', () => {
  it('overlap: exit 0 clear, 1 on the same file, 2 on a migration number clash', () => {
    const w = world('overlap');
    git(w.clone, 'checkout', '-q', '-b', 'task/12-x');
    writeFileSync(path.join(w.clone, 'src', 'a.ts'), 'export const a = 3;\n');
    setData(w, { prs: [node({ number: 20, branch: 'task/19-y', files: [['docs/x.md', 'MODIFIED']] })] });
    expect(task(w, w.clone, 'overlap').status).toBe(0);
    setData(w, { prs: [node({ number: 20, branch: 'task/19-y', files: [['src/a.ts', 'MODIFIED']] })] });
    const warn = task(w, w.clone, 'overlap');
    expect(warn.status, warn.out).toBe(1);
    expect(warn.out).toContain('WARNING   same files as #20 (task/19-y, founder-b): src/a.ts');
    writeFileSync(path.join(w.clone, 'src', 'cloud', 'migrations', '0002_mine.ts'), 'export {}\n');
    setData(w, { prs: [node({ number: 20, branch: 'task/19-y', files: [['src/cloud/migrations/0002_theirs.ts', 'ADDED']] })] });
    const block = task(w, w.clone, 'overlap');
    expect(block.status, block.out).toBe(2);
    expect(block.out).toContain('BLOCKING  migration number 2 is also added by #20');
  });

  it('status lists open PRs with author, branch, push age, CI and scope, and claims without a PR', () => {
    const w = world('status');
    setData(w, {
      prs: [node({ number: 20, branch: 'task/19-y', body: 'Closes #19\n\n## Scope\nsubsystems: worker\npaths: src/worker/**\ninterfaces: none\nmigrations: none' })],
      issues: [{ number: 19, title: 'has a PR', assignees: [], updatedAt: new Date().toISOString() }, { number: 30, title: 'Orphan claim', assignees: [{ login: 'founder-b' }], updatedAt: new Date().toISOString() }],
    });
    const r = task(w, w.clone, 'status');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('#20 [draft] PR 20');
    expect(r.out).toContain('founder-b · task/19-y -> main · last push 0m ago · CI pass');
    expect(r.out).toContain('scope: worker · src/worker/**');
    expect(r.out).toContain('In progress without a PR (1):');
    expect(r.out).toContain('#30 Orphan claim · founder-b');
  });

  it('stale lists idle PRs and orphan claims, and --comment asks once on each', () => {
    const w = world('stale');
    const old = new Date(Date.now() - 30 * 3600_000).toISOString();
    setData(w, { prs: [node({ number: 20, branch: 'task/19-y', lastPush: old })], issues: [{ number: 30, title: 'Orphan', assignees: [], updatedAt: old }] });
    const r = task(w, w.clone, 'stale', '--comment');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('PR #20 task/19-y (founder-b): no push for 30h');
    expect(r.out).toContain('issue #30 Orphan: in progress 30h with no PR');
    const posted = ghCalls(w).filter((c) => c.args[1] === 'comment');
    expect(posted.map((c) => c.args.slice(0, 3))).toEqual([['pr', 'comment', '20'], ['issue', 'comment', '30']]);
    expect(posted[0].body).toContain('<!-- devflow:stale -->');
  });

  it('start claims an issue: overlap first, then assign + label, worktree, spec commit, push, draft PR with the Scope block', () => {
    const w = stateful(world('start'));
    setData(w, { issue: { number: 12, title: 'Inbox: retry a failed reply', state: 'OPEN', assignees: [], labels: [], url: 'u' } });
    const r = task(w, w.clone, 'start', '12', '--paths', 'src/worker/inbox/**', '--label', 'rehearsal');
    expect(r.status, r.out).toBe(0);
    const wt = path.join(w.clone, '.worktrees', '12-inbox-retry-a-failed-reply');
    expect(existsSync(wt)).toBe(true);
    expect(git(wt, 'branch', '--show-current')).toBe('task/12-inbox-retry-a-failed-reply');
    const msg = git(wt, 'log', '-1', '--format=%B');
    expect(msg).toContain('spec(#12): Inbox: retry a failed reply');
    // The spec commit reaches main with the merge: it names the issue but never closes it (#430). The PR body does.
    expect(msg).toContain('Issue: #12');
    expect(msg).not.toMatch(CLOSING);
    expect(msg).toContain('## Scope\nsubsystems: worker\npaths: src/worker/inbox/**\ninterfaces: none\nmigrations: none');
    expect(git(w.remote, 'rev-parse', 'task/12-inbox-retry-a-failed-reply')).toBe(git(wt, 'rev-parse', 'HEAD'));
    const calls = ghCalls(w);
    const order = calls.map((c) => c.args.slice(0, 2).join(' '));
    expect(order.indexOf('api graphql')).toBeLessThan(order.indexOf('issue edit'));
    expect(calls.find((c) => c.args[1] === 'edit')?.args).toEqual(expect.arrayContaining(['--add-assignee', '@me', '--add-label', 'status:in-progress', 'subsystem:worker', 'rehearsal']));
    const create = calls.find((c) => c.args[0] === 'pr' && c.args[1] === 'create');
    expect(create?.args).toEqual(expect.arrayContaining(['--draft', '--base', 'main', '--head', 'task/12-inbox-retry-a-failed-reply', '--label', 'rehearsal']));
    expect(create?.body).toContain('Closes #12');
    expect(create?.body).toContain('## Scope\nsubsystems: worker\npaths: src/worker/inbox/**');
    expect(r.out).toContain('draft PR: https://github.com/o/r/pull/100');
    // The claim, in the shared fake GitHub: one live marker comment, the assignment, the labels and the draft PR.
    const st = ghState(w);
    const claims = L.claimState(libComments(st));
    expect(claims.live.map((c) => c.login)).toEqual(['founder-a']);
    expect(r.out).toContain(`claim marker comment ${claims.winner!.id}`);
    expect(st.issues['12'].assignees).toEqual(['founder-a']);
    expect(st.issues['12'].labels).toEqual(expect.arrayContaining(['status:in-progress', 'subsystem:worker', 'rehearsal']));
    expect(st.prs.map((p) => [p.number, p.headRefName, p.author, p.isDraft])).toEqual([[100, 'task/12-inbox-retry-a-failed-reply', 'founder-a', true]]);
  });

  it('start refuses, claiming nothing, when another open PR already claims the issue', () => {
    const w = stateful(world('start-dup'));
    setData(w, { issue: { number: 12, title: 'Inbox retry', state: 'OPEN', assignees: [], labels: [], url: 'u' },
      prs: [node({ number: 20, branch: 'task/12-inbox-retry', author: 'founder-b', body: 'Closes #12' })] });
    const r = task(w, w.clone, 'start', '12');
    expect(r.status).toBe(2);
    expect(r.out).toContain('BLOCKING  issue #12 is already claimed by #20 (task/12-inbox-retry, founder-b)');
    expect(r.out).toContain('nothing was claimed');
    expect(ghCalls(w).some((c) => c.args[1] === 'edit' || c.args[1] === 'create')).toBe(false);
    expect(existsSync(path.join(w.clone, '.worktrees'))).toBe(false);
  });

  it('recover on another computer: a fresh clone gets the worktree, the PR body, the last commits and the next steps', () => {
    const w = stateful(world('recover'));
    setData(w, { issue: { number: 12, title: 'Inbox retry', state: 'OPEN', assignees: [], labels: [], url: 'u' } });
    expect(task(w, w.clone, 'start', '12').status).toBe(0);
    const wt = path.join(w.clone, '.worktrees', '12-inbox-retry');
    writeFileSync(path.join(wt, 'src', 'retry.ts'), 'export {}\n');
    expect(task(w, wt, 'checkpoint', 'retry skeleton').status).toBe(0);
    const second = path.join(w.base, 'second');
    git(w.base, 'clone', '-q', w.remote, second);
    setData(w, { prs: [node({ number: 100, branch: 'task/12-inbox-retry', body: 'Closes #12\n\n## Scope\nsubsystems: worker' })],
      prList: [{ number: 100, title: 'Inbox retry (#12)', url: 'https://github.com/o/r/pull/100', state: 'OPEN', isDraft: true, body: 'Closes #12\n\n## Scope\nsubsystems: worker' }],
      comments: [{ body: '## Handoff: issue #12\nnext: write the retry test', createdAt: '2026-12-04T20:00:00Z' }] });
    const r = task(w, second, 'recover', '12');
    expect(r.status, r.out).toBe(0);
    const wt2 = path.join(second, '.worktrees', '12-inbox-retry');
    expect(git(wt2, 'branch', '--show-current')).toBe('task/12-inbox-retry');
    expect(existsSync(path.join(wt2, 'src', 'retry.ts'))).toBe(true);
    expect(r.out).toContain('PR #100 [OPEN, draft] Inbox retry (#12)');
    expect(r.out).toContain('wip(#12): checkpoint — retry skeleton');
    expect(r.out).toContain('Latest handoff on issue #12');
    expect(r.out).toContain(`cd "${wt2}"`);
  });

  it('cleanup removes a clean worktree whose PR is merged or closed, and keeps a dirty one', () => {
    const w = stateful(world('cleanup'));
    setData(w, { issue: { number: 12, title: 'Inbox retry', state: 'OPEN', assignees: [], labels: [], url: 'u' } });
    expect(task(w, w.clone, 'start', '12').status).toBe(0);
    const wt = path.join(w.clone, '.worktrees', '12-inbox-retry');
    setData(w, { prList: [{ number: 100, state: 'CLOSED' }] });
    expect(task(w, w.clone, 'cleanup', '--dry-run').out).toContain(`would remove ${wt}`);
    writeFileSync(path.join(wt, 'scratch.txt'), 'x\n');
    expect(task(w, w.clone, 'cleanup').out).toContain('it has uncommitted files');
    spawnSync(process.execPath, ['-e', "require('fs').unlinkSync('scratch.txt')"], { cwd: wt });
    const r = task(w, w.clone, 'cleanup');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(`removed ${wt}`);
    expect(existsSync(wt)).toBe(false);
  });

  it('finish refuses on a protected branch and with uncommitted changes', () => {
    const w = world('finish');
    expect(task(w, w.clone, 'finish').out).toContain('finish refused on main');
    git(w.clone, 'checkout', '-q', '-b', 'task/12-x');
    writeFileSync(path.join(w.clone, 'src', 'a.ts'), 'export const a = 9;\n');
    expect(task(w, w.clone, 'finish').out).toContain('run node scripts/dev/task.mjs checkpoint first');
  });

  it('doctor reports each prerequisite on a fresh clone', () => {
    const w = world('doctor');
    setData(w, { labels: L.LABELS.map(([n]) => n) });
    const before = task(w, w.clone, 'doctor');
    expect(before.out).toMatch(/OK\s+git\s/);
    expect(before.out).toMatch(/OK\s+gh sign-in\s+signed in as founder-a/);
    expect(before.out).toMatch(/OK\s+base branch\s+origin\/main present/);
    expect(before.out).toMatch(/OK\s+labels\s+all \d+ devflow labels exist/);
    expect(before.out).toMatch(/OK\s+worktrees/);
    // The scratch clone has no .claude/ of its own, so doctor says where the hook installer is missing.
    expect(before.out).toMatch(/WARN\s+git hooks/);
  });
});

// ---- the claim protocol (CONTRIBUTING.md): pure decisions, the lib against the stateful fake, the CLI racing ----
describe('devflow-lib: the claim protocol', () => {
  const at = '2026-12-01T00:00:00Z';
  const c = (id: number, body: string, when = at): Comment => ({ id, author: 'x', body, createdAt: when, updatedAt: when });
  const claim = (id: number, login: string, extra: { supersedes?: number; kind?: string; beat?: string } = {}) =>
    c(id, L.claimBody({ issue: 12, nonce: `n${id}`, login, host: 'pc', ...extra }));
  const rel = (id: number, of: number, login: string) => c(id, L.releaseBody({ claim: of, nonce: `n${of}`, login, reason: 'done' }));

  it('the live claim with the lowest comment id wins; released and superseded claims are dead', () => {
    expect(L.claimState([]).winner).toBeNull();
    expect(L.claimState([c(5, 'a plain comment'), claim(9, 'founder-b'), claim(7, 'founder-a')]).winner).toMatchObject({ id: 7, login: 'founder-a', host: 'pc' });
    let st = L.claimState([claim(7, 'founder-a'), claim(9, 'founder-b'), rel(10, 7, 'founder-a')]);
    expect(st.winner?.id).toBe(9);
    expect(st.claims.find((x) => x.id === 7)).toMatchObject({ live: false, deadWhy: 'released' });
    st = L.claimState([claim(7, 'founder-a'), claim(12, 'founder-b', { supersedes: 7 })]);
    expect(st.winner).toMatchObject({ id: 12, supersedes: 7 });
    expect(st.claims.find((x) => x.id === 7)?.deadWhy).toBe('superseded by comment 12');
    st = L.claimState([claim(7, 'founder-a'), rel(8, 7, 'founder-a')]);
    expect([st.winner, st.live]).toEqual([null, []]);
    // A broken marker and a release of an unknown claim change nothing.
    expect(L.claimState([c(3, '<!-- devflow:claim {broken -->'), claim(4, 'founder-a'), rel(5, 99, 'x')]).winner?.id).toBe(4);
  });

  it('a claim is idle since its comment, its heartbeat or its branch push, whichever is latest', () => {
    const now = Date.parse('2026-12-05T00:00:00Z');
    const [x] = L.claimState([claim(7, 'founder-a')]).claims;
    expect(L.claimIdleMs(x, { now })).toBe(4 * 86400_000);
    expect(L.claimIdleMs(x, { now, lastPush: '2026-12-04T00:00:00Z' })).toBe(86400_000);
    const [b] = L.claimState([claim(8, 'runner', { kind: 'supervisor', beat: '2026-12-04T12:00:00Z' })]).claims;
    expect(L.claimIdleMs(b, { now })).toBe(12 * 3600_000);
    expect(L.claimIdleMs(null, { now })).toBe(Infinity);
  });

  it('claimIssue and releaseClaim on the stateful fake: a loser changes nothing; the assignment stays while the same login holds a live claim', () => {
    const state = path.join(scratch('claim-lib'), 'gh-state.json');
    const founderA = fakeGh(state, 'founder-a');
    const founderB = fakeGh(state, 'founder-b');
    const issue = () => (JSON.parse(readFileSync(state, 'utf8')) as GhState).issues['12'];
    const a1 = L.claimIssue(founderA, { slug: 'o/r', issue: 12, login: 'founder-a', host: 'pc1', nonce: 'a1', settleMs: 0 });
    expect(a1.won).toBe(true);
    expect(issue()).toMatchObject({ assignees: ['founder-a'], labels: ['status:in-progress'] });
    const c1 = L.claimIssue(founderB, { slug: 'o/r', issue: 12, login: 'founder-b', host: 'pc9', nonce: 'c1', settleMs: 0 });
    expect(c1.won).toBe(false);
    expect(c1.winner?.id).toBe(a1.claim.id);
    expect(issue().assignees).toEqual(['founder-a']);
    // founder-a's runner on another computer also holds a live claim (a higher id, so a1 still wins).
    const a2 = L.postComment(founderA, 'o/r', 12, L.claimBody({ issue: 12, nonce: 'a2', login: 'founder-a', host: 'pc2', kind: 'supervisor' }));
    let r = L.releaseClaim(founderA, { slug: 'o/r', issue: 12, claim: a1.claim, login: 'founder-a', reason: 'test' });
    expect(r.state.live.map((x) => x.id)).toEqual([a2.id]);
    expect(issue()).toMatchObject({ assignees: ['founder-a'], labels: ['status:in-progress'] });
    expect(L.verifyClaim(founderA, { slug: 'o/r', issue: 12, claim: { id: a2.id } }).mine).toBe(true);
    r = L.releaseClaim(founderA, { slug: 'o/r', issue: 12, claim: { id: a2.id, nonce: 'a2' }, login: 'founder-a', reason: 'test' });
    expect(r).toMatchObject({ state: { live: [] }, edited: true });
    expect(issue()).toMatchObject({ assignees: [], labels: [] });
    expect(L.verifyClaim(founderA, { slug: 'o/r', issue: 12, claim: { id: a2.id } })).toMatchObject({ mine: false, winner: null });
  });

  it('the stateful fake serialises concurrent writers: comment ids are unique and increasing', async () => {
    const state = path.join(scratch('fake-lock'), 'gh-state.json');
    const post = (i: number) => new Promise<number>((resolve) => {
      const p = spawn(process.execPath, [FAKE_GH, 'api', '-X', 'POST', 'repos/o/r/issues/5/comments', '--input', '-'],
        { env: { ...process.env, DEVFLOW_FAKE_GH_STATE: state, DEVFLOW_FAKE_GH_LOGIN: `u${i}`, DEVFLOW_FAKE_GH_DATA: '', DEVFLOW_FAKE_GH_LOG: '' } });
      let o = '';
      p.stdout.on('data', (d) => { o += d; });
      p.on('close', () => resolve(Number(JSON.parse(o).id)));
      p.stdin.end(JSON.stringify({ body: `c${i}` }));
    });
    const ids = await Promise.all([0, 1, 2, 3, 4, 5, 6, 7].map(post));
    expect([...ids].sort((a, b) => a - b)).toEqual([1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008]);
    const st = JSON.parse(readFileSync(state, 'utf8')) as GhState;
    expect(st.comments.map((x) => x.id).sort((a, b) => a - b)).toEqual([1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008]);
  });
});

describe('devflow-lib: the runner queue and the supervisor hooks', () => {
  const form = (o: Record<string, string>) => Object.entries(o).map(([h, v]) => `### ${h}\n\n${v}`).join('\n\n');
  const full = {
    Objective: 'Retry a failed reply once.',
    Scope: '- `src/worker/inbox/**` — the inbox\n- test/worker.inbox*.test.ts',
    'Non-goals': 'No new UI.',
    'Acceptance criteria': '- [ ] A failed reply is retried once\n- [x] The retry is logged',
    Dependencies: 'Needs #12 and #40 merged; this is #41.',
    'Verification commands': '```bash\n$ npx vitest run test/worker.inbox.test.ts\nnpm run typecheck\n```',
  };

  it('runnerTaskFromIssue reads the task issue form and the optional Runner section', () => {
    const r = L.runnerTaskFromIssue({ number: 41, title: 'Inbox: retry a failed reply',
      body: form({ ...full, Runner: 'kind: devflow\npriority: 20\nlanes: inbox, ai\nallow-web: yes\nmax-attempts: 2' }) });
    expect(r.problems).toEqual([]);
    expect(r.task).toEqual({ id: '41-inbox-retry-a-failed-reply', title: 'Inbox: retry a failed reply', kind: 'devflow', priority: 20,
      deps: ['#12', '#40'], lanes: ['inbox', 'ai'], files: ['src/worker/inbox/**', 'test/worker.inbox*.test.ts'],
      brief: 'Retry a failed reply once.\n\nNon-goals:\nNo new UI.', acceptance: ['A failed reply is retried once', 'The retry is logged'],
      verification: ['npx vitest run test/worker.inbox.test.ts', 'npm run typecheck'], allowWeb: true, maxAttempts: 2, issue: 41 });
    expect(r.scope.subsystems).toContain('worker');
    // Defaults without a Runner section; a Scope block (as in a PR body) is read as one, Runner interfaces are added.
    const d = L.runnerTaskFromIssue({ number: 7, title: 'Small fix', body: form({ ...full,
      Scope: 'subsystems: shared\npaths: src/shared/protocol.ts\ninterfaces: src/shared/protocol.ts', Runner: 'interfaces: scripts/dev/devflow-lib.mjs' }) });
    expect(d.problems).toEqual([]);
    expect(d.task).toMatchObject({ kind: 'task', priority: 50, lanes: [], allowWeb: false, maxAttempts: 3, files: ['src/shared/protocol.ts'] });
    expect(d.scope).toEqual({ subsystems: ['shared'], paths: ['src/shared/protocol.ts'], interfaces: ['src/shared/protocol.ts', 'scripts/dev/devflow-lib.mjs'], migrations: [] });
  });

  it('runnerTaskFromIssue lists what an unfinished issue lacks, and refuses bad Runner values', () => {
    const empty = L.runnerTaskFromIssue({ number: 9, title: 'Empty', body: form({ Objective: '_No response_', Scope: '_No response_', 'Acceptance criteria': 'none' }) });
    expect(empty.problems).toHaveLength(4);
    for (const [k, word] of ['Objective', 'Scope', 'Acceptance criteria', 'Verification commands'].entries()) expect(empty.problems[k]).toContain(word);
    const bad = L.runnerTaskFromIssue({ number: 9, title: 'Bad', body: form({ ...full, Runner: 'kind: deploy\npriority: high\nmax-attempts: 0' }) });
    expect(bad.problems).toEqual([expect.stringContaining('kind "deploy"'), expect.stringContaining('priority "high"'), expect.stringContaining('max-attempts "0"')]);
    expect(bad.task).toMatchObject({ priority: 50, maxAttempts: 3 });
  });

  it('labelAddedBy names who added a label most recently; heartbeatClaim moves the idle clock and only the claim login may beat', () => {
    const state = path.join(scratch('runner-hooks'), 'gh-state.json');
    const [founderA, founderB, mallory] = ['founder-a', 'founder-b', 'mallory'].map((who) => fakeGh(state, who));
    expect(L.labelAddedBy(founderA, 'o/r', 12, 'runner')).toBeNull();
    expect(mallory(['issue', 'edit', '12', '--add-label', 'runner']).code).toBe(0);
    expect(L.labelAddedBy(founderA, 'o/r', 12, 'runner')).toBe('mallory');
    expect(founderB(['issue', 'edit', '12', '--remove-label', 'runner']).code).toBe(0);
    expect(founderB(['issue', 'edit', '12', '--add-label', 'runner']).code).toBe(0);
    expect(L.labelAddedBy(founderA, 'o/r', 12, 'runner')).toBe('founder-b');

    const won = L.claimIssue(founderA, { slug: 'o/r', issue: 12, login: 'founder-a', host: 'pc1', nonce: 'a1', kind: 'supervisor', settleMs: 0 });
    expect(won.won).toBe(true);
    const winner = () => L.claimState((JSON.parse(readFileSync(state, 'utf8')) as GhState).comments
      .map((x) => ({ id: x.id, author: x.user, body: x.body, createdAt: x.created_at, updatedAt: x.updated_at }))).winner!;
    const beat = '2099-01-01T00:00:00Z';
    L.heartbeatClaim(founderA, { slug: 'o/r', issue: 12, claim: winner() as Claim & { nonce: string }, at: beat });
    expect(winner()).toMatchObject({ id: won.claim.id, login: 'founder-a', host: 'pc1', kind: 'supervisor', beat, live: true });
    expect(L.claimIdleMs(winner(), { now: Date.parse(beat) + 1000 })).toBe(1000);
    expect(() => L.heartbeatClaim(founderB, { slug: 'o/r', issue: 12, claim: winner() as Claim & { nonce: string }, at: '2099-02-01T00:00:00Z' })).toThrow();
    expect(winner().beat).toBe(beat);
  });
});

describe('task.mjs claims on the stateful fake: race, takeover, release', () => {
  const issue12 = { issue: { number: 12, title: 'Inbox retry', state: 'OPEN', assignees: [], labels: [], url: 'u' } };

  it('race: two clones start the same issue at once; exactly one wins and the loser leaves no assignment, label, branch or PR', async () => {
    const w = stateful(world('race'));
    setData(w, issue12);
    const second = path.join(w.base, 'second');
    git(w.base, 'clone', '-q', w.remote, second);
    const race = { DEVFLOW_FAKE_GH_BARRIER: '2', DEVFLOW_CLAIM_SETTLE_MS: '300' };
    const [a, k] = await Promise.all([
      taskAsync(w, w.clone, { ...race, DEVFLOW_FAKE_GH_LOGIN: 'founder-a' }, 'start', '12', '--paths', 'src/worker/inbox/**'),
      taskAsync(w, second, { ...race, DEVFLOW_FAKE_GH_LOGIN: 'founder-b' }, 'start', '12', '--paths', 'src/worker/inbox/**'),
    ]);
    const st = ghState(w);
    const claims = L.claimState(libComments(st));
    // Both passed the pre-check and posted a marker: the lower comment id decides.
    expect(claims.claims.map((x) => x.login).sort(), `${a.out}\n----\n${k.out}`).toEqual(['founder-a', 'founder-b']);
    const [first, second_] = claims.claims;
    const winner = first.login!;
    const loser = second_.login!;
    expect(claims.live.map((x) => x.id)).toEqual([first.id]);
    expect(second_.deadWhy).toBe('released');
    const [wr, lr, wClone, lClone] = winner === 'founder-a' ? [a, k, w.clone, second] : [k, a, second, w.clone];
    expect(wr.status, wr.out).toBe(0);
    expect(lr.status, lr.out).toBe(2);
    expect(lr.out).toContain(`issue #12 was claimed first by comment ${first.id} by ${winner}`);
    expect(st.issues['12'].assignees).toEqual([winner]);
    expect(st.issues['12'].labels.filter((l) => l === 'status:in-progress')).toHaveLength(1);
    expect(st.issues['12'].events.filter((e) => e.actor.login === loser)).toEqual([]);
    expect(st.prs.map((p) => [p.author, p.headRefName])).toEqual([[winner, 'task/12-inbox-retry']]);
    expect(git(w.remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/task/')).toBe('task/12-inbox-retry');
    expect(existsSync(path.join(lClone, '.worktrees'))).toBe(false);
    expect(existsSync(path.join(wClone, '.worktrees', '12-inbox-retry'))).toBe(true);
  });

  it('start --takeover: refused while the claim is fresh; after 72 h idle a new claim supersedes it and continues its branch and PR', () => {
    const w = stateful(world('takeover'));
    setData(w, issue12);
    expect(taskAs(w, w.clone, { DEVFLOW_FAKE_GH_LOGIN: 'founder-b' }, 'start', '12').status).toBe(0);
    const second = path.join(w.base, 'second');
    git(w.base, 'clone', '-q', w.remote, second);
    const fresh = taskAs(w, second, { DEVFLOW_FAKE_GH_LOGIN: 'founder-a' }, 'start', '12', '--takeover');
    expect(fresh.status, fresh.out).toBe(2);
    expect(fresh.out).toContain('a takeover needs 72 hours without activity');
    expect(L.claimState(libComments(ghState(w))).claims).toHaveLength(1);
    const later = new Date(Date.now() + 73 * 3600_000).toISOString();
    const r = taskAs(w, second, { DEVFLOW_FAKE_GH_LOGIN: 'founder-a', DEVFLOW_NOW: later }, 'start', '12', '--takeover');
    expect(r.status, r.out).toBe(0);
    const st = ghState(w);
    const claims = L.claimState(libComments(st));
    expect(claims.live.map((x) => x.login)).toEqual(['founder-a']);
    expect(claims.winner!.supersedes).toBe(claims.claims[0].id);
    expect(claims.claims[0]).toMatchObject({ login: 'founder-b', live: false, deadWhy: `superseded by comment ${claims.winner!.id}` });
    expect(git(path.join(second, '.worktrees', '12-inbox-retry'), 'branch', '--show-current')).toBe('task/12-inbox-retry');
    expect(st.prs).toHaveLength(1);
    expect(st.prs[0].comments.at(-1)?.body).toContain(`Taken over by founder-a`);
    expect(st.issues['12'].assignees).toContain('founder-a');
  });

  it("release: a release marker for this computer's live claim, then the assignment and status:in-progress go; branch and PR stay", () => {
    const w = stateful(world('release'));
    setData(w, issue12);
    expect(task(w, w.clone, 'start', '12', '--paths', 'src/worker/inbox/**').status).toBe(0);
    const r = task(w, w.clone, 'release', '12');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('[release] released comment');
    const st = ghState(w);
    const claims = L.claimState(libComments(st));
    expect(claims.live).toEqual([]);
    expect(claims.claims[0].deadWhy).toBe('released');
    expect(st.issues['12'].assignees).toEqual([]);
    expect(st.issues['12'].labels).toEqual(['subsystem:worker']);
    expect(st.prs.map((p) => p.state)).toEqual(['OPEN']);
    const again = task(w, w.clone, 'release', '12');
    expect(again.status).toBe(1);
    expect(again.out).toContain('hold no live claim on #12');
  });
});
