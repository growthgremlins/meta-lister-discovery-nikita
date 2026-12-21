import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The SessionStart hook (installs a missing pre-push hook, prints task.mjs status --brief) and the PostToolUse
 * checkpoint nudge, run as real child processes on scratch repos, with test/fixtures/devflow/fake-gh.mjs in place of
 * the GitHub CLI (no network). Scratch folders are named meta-lister-* so test/setup/temp-cleanup.ts removes them.
 */
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HOOKS = path.join(ROOT, '.claude', 'hooks');
const SESSION = path.join(HOOKS, 'session-start.mjs');
const NUDGE = path.join(HOOKS, 'checkpoint-nudge.mjs');
const HOOK_SOURCE = path.join(ROOT, '.claude', 'git-hooks', 'pre-push');
const FAKE_GH = path.join(ROOT, 'test', 'fixtures', 'devflow', 'fake-gh.mjs');

const scratch = (tag: string) => mkdtempSync(path.join(tmpdir(), `meta-lister-devflow-${tag}-`));
function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=devflow-test', '-c', 'user.email=devflow@test.invalid', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}
function run(script: string, input: unknown, env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [script], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, ...env }, timeout: 30_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const context = (stdout: string) => (stdout ? (JSON.parse(stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }).hookSpecificOutput : null);
const hookTarget = (repo: string) => path.join(git(repo, 'rev-parse', '--absolute-git-dir'), 'hooks', 'pre-push');
const lf = (s: string) => s.replace(/\r\n/g, '\n');

describe('SessionStart hook', () => {
  it('installs a missing pre-push hook once, then stays silent (status off)', () => {
    const repo = scratch('ss-install');
    git(repo, 'init', '-q');
    const first = run(SESSION, { cwd: repo, hook_event_name: 'SessionStart' }, { DEVFLOW_NO_STATUS: '1' });
    expect(first.status, first.stderr).toBe(0);
    const out = context(first.stdout);
    expect(out?.hookEventName).toBe('SessionStart');
    expect(out?.additionalContext).toContain('pre-push hook installed');
    expect(lf(readFileSync(hookTarget(repo), 'utf8'))).toBe(lf(readFileSync(HOOK_SOURCE, 'utf8')));
    const again = run(SESSION, { cwd: repo }, { DEVFLOW_NO_STATUS: '1' });
    expect(again.status).toBe(0);
    expect(again.stdout).toBe('');
  });

  it('never replaces another pre-push hook (no --force); it reports it instead', () => {
    const repo = scratch('ss-other');
    git(repo, 'init', '-q');
    const target = hookTarget(repo);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, '#!/bin/sh\nexit 0\n');
    const r = run(SESSION, { cwd: repo }, { DEVFLOW_NO_STATUS: '1' });
    expect(r.status).toBe(0);
    expect(context(r.stdout)?.additionalContext).toContain('The pre-push hook is not active');
    expect(readFileSync(target, 'utf8')).toBe('#!/bin/sh\nexit 0\n');
  });

  it('adds task.mjs status --brief from GitHub (fake gh) to the context', () => {
    const repo = scratch('ss-status');
    git(repo, 'init', '-q');
    mkdirSync(path.join(repo, 'scripts', 'dev'), { recursive: true });
    for (const f of ['task.mjs', 'devflow-lib.mjs']) copyFileSync(path.join(ROOT, 'scripts', 'dev', f), path.join(repo, 'scripts', 'dev', f));
    const data = path.join(repo, 'gh.json');
    writeFileSync(data, JSON.stringify({
      prs: [{ number: 301, title: 'Inbox retry', url: 'u', isDraft: true, headRefName: 'task/300-inbox-retry', baseRefName: 'main', updatedAt: new Date().toISOString(),
        body: 'Closes #300\n\n## Scope\nsubsystems: worker\npaths: src/worker/inbox/**\ninterfaces: none\nmigrations: none\n', author: { login: 'founder-b' },
        labels: { nodes: [] }, commits: { nodes: [{ commit: { oid: 'a', committedDate: new Date().toISOString(), statusCheckRollup: { state: 'SUCCESS' } } }] },
        files: { totalCount: 1, nodes: [{ path: 'src/worker/inbox/retry.ts', changeType: 'ADDED' }] } }],
      issues: [{ number: 310, title: 'Claimed, no PR yet', assignees: [{ login: 'founder-a' }], updatedAt: new Date().toISOString(), url: 'u' }],
    }));
    const r = run(SESSION, { cwd: repo }, { DEVFLOW_FAKE_GH: FAKE_GH, DEVFLOW_FAKE_GH_DATA: data, DEVFLOW_REPO: 'o/r' });
    expect(r.status, r.stderr).toBe(0);
    const text = context(r.stdout)?.additionalContext ?? '';
    expect(text).toContain('pre-push hook installed');
    expect(text).toContain('[devflow] o/r · base main · 1 open PR(s) · 1 claim(s) without a PR');
    expect(text).toContain('#301 draft founder-b task/300-inbox-retry');
    expect(text).toContain('ci pass · worker · src/worker/inbox/**');
    expect(text).toContain('#310 claimed without a PR by founder-a');
  });

  it('prints nothing outside a git checkout', () => {
    const r = run(SESSION, { cwd: scratch('ss-none') }, { DEVFLOW_NO_STATUS: '1' });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });
});

type NudgeModule = {
  nudgeText(f: Record<string, unknown>, now: number): string | null;
  hook(input: Record<string, unknown>, now?: number): string | null;
};

describe('checkpoint nudge (PostToolUse)', () => {
  const MIN = 60_000;
  const now = Date.parse('2026-12-04T20:00:00Z');

  it('decides from the facts: task branches only, 15 minutes, uncommitted or unpushed', async () => {
    const m = (await import(pathToFileURL(NUDGE).href)) as NudgeModule;
    expect(m.nudgeText({ branch: 'main', dirty: true, headTime: now - 60 * MIN }, now)).toBeNull();
    expect(m.nudgeText({ branch: 'consolidation/harness', dirty: true, headTime: now - 60 * MIN }, now)).toBeNull();
    expect(m.nudgeText({ branch: 'task/12-x', dirty: true, headTime: now - 5 * MIN, unpushed: 0 }, now)).toBeNull();
    expect(m.nudgeText({ branch: 'task/12-x', dirty: false, headTime: now - 60 * MIN, unpushed: 0 }, now)).toBeNull();
    expect(m.nudgeText({ branch: 'task/12-x', dirty: true, headTime: now - 16 * MIN, unpushed: 0 }, now)).toContain('uncommitted changes older than 15 minutes');
    const both = m.nudgeText({ branch: 'task/12-x', dirty: true, headTime: now - 20 * MIN, unpushed: 2, oldestUnpushedTime: now - 30 * MIN }, now) ?? '';
    expect(both).toContain('uncommitted changes and 2 unpushed commit(s)');
    expect(both).toContain('node scripts/dev/task.mjs checkpoint');
    expect(m.nudgeText({ branch: 'task/12-x', dirty: false, unpushed: 1, oldestUnpushedTime: now - 10 * MIN }, now)).toBeNull();
  });

  it('nudges at most once per 10 minutes on a real repo, and checks git at most once a minute', async () => {
    process.env.CLAUDE_NUDGE_STATE_DIR = path.join(scratch('nudge-state'), 'state');
    const m = (await import(`${pathToFileURL(NUDGE).href}?state=${Date.now()}`)) as NudgeModule;
    const repo = scratch('nudge-repo');
    git(repo, 'init', '-q');
    git(repo, 'checkout', '-q', '-b', 'task/12-x');
    const old = new Date(Date.now() - 40 * MIN).toISOString();
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@test.invalid', 'commit', '-q', '--allow-empty', '-m', 'old'],
      { cwd: repo, env: { ...process.env, GIT_COMMITTER_DATE: old, GIT_AUTHOR_DATE: old } });
    writeFileSync(path.join(repo, 'work.txt'), 'unsaved\n');
    const t0 = Date.now();
    const input = { cwd: repo, session_id: 'nudge-1' };
    expect(m.hook(input, t0)).toContain('task/12-x has uncommitted changes');
    expect(m.hook(input, t0 + 2 * MIN)).toBeNull(); // within 10 minutes of the last nudge
    expect(m.hook(input, t0 + 11 * MIN)).toContain('task/12-x has uncommitted changes');
    expect(m.hook({ cwd: repo, session_id: 'nudge-2' }, t0)).toContain('checkpoint'); // per session
    expect(m.hook({ session_id: 'no-cwd' }, t0)).toBeNull();
    // A clean tree with nothing to push: checked, no nudge, and no new check for a minute.
    const clean = scratch('nudge-clean');
    git(clean, 'init', '-q');
    git(clean, 'checkout', '-q', '-b', 'task/13-y');
    git(clean, 'commit', '-q', '--allow-empty', '-m', 'fresh');
    expect(m.hook({ cwd: clean, session_id: 'nudge-3' }, t0)).toBeNull();
    const state = JSON.parse(readFileSync(path.join(process.env.CLAUDE_NUDGE_STATE_DIR, 'nudge-3.json'), 'utf8')) as { checkedAt: number; nudgedAt?: number };
    expect(state.checkedAt).toBe(t0);
    expect(state.nudgedAt).toBeUndefined();
  });

  it('the CLI prints a PostToolUse context line, or nothing', () => {
    const repo = scratch('nudge-cli');
    git(repo, 'init', '-q');
    git(repo, 'checkout', '-q', '-b', 'task/14-z');
    const old = new Date(Date.now() - 40 * 60_000).toISOString();
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@test.invalid', 'commit', '-q', '--allow-empty', '-m', 'old'],
      { cwd: repo, env: { ...process.env, GIT_COMMITTER_DATE: old, GIT_AUTHOR_DATE: old } });
    writeFileSync(path.join(repo, 'a.txt'), 'x\n');
    const env = { CLAUDE_NUDGE_STATE_DIR: path.join(scratch('nudge-cli-state'), 's') };
    const r = run(NUDGE, { cwd: repo, session_id: 'cli', hook_event_name: 'PostToolUse' }, env);
    expect(r.status, r.stderr).toBe(0);
    expect(context(r.stdout)?.additionalContext).toContain('[checkpoint] task/14-z');
    expect(run(NUDGE, { cwd: repo, session_id: 'cli' }, env).stdout).toBe('');
    expect(run(NUDGE, {}, env).stdout).toBe('');
    expect(existsSync(env.CLAUDE_NUDGE_STATE_DIR)).toBe(true);
  });
});
