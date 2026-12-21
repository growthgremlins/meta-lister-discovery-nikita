#!/usr/bin/env node
// Installs .claude/git-hooks/pre-push into the clone's COMMON git dir (git rev-parse --git-common-dir)/hooks, so
// every worktree of the clone runs it. The hook refuses pushes that update or delete main, and deletes or rewrites
// (force / non-fast-forward) of dev/m0-lean-slice and consolidation/candidate. See docs/dev/AGENT_WORKFLOW.md.
//   node .claude/hooks/install-git-hooks.mjs            install (idempotent); replaces an OLDER copy of this same hook
//                                                       (lower "devflow-hook-version"), refuses any other pre-push
//   node .claude/hooks/install-git-hooks.mjs --force    replace a different existing pre-push
//   node .claude/hooks/install-git-hooks.mjs --check    exit 0 if installed and current, 1 if not; changes nothing
//   node .claude/hooks/install-git-hooks.mjs --session-start   one line of context if not installed (the SessionStart
//                                                       hook is .claude/hooks/session-start.mjs, which installs it)
// Runs in the current folder's clone; --repo <dir> names another one.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const HOOK_SOURCE = fileURLToPath(new URL('../git-hooks/pre-push', import.meta.url));
const lf = (s) => s.replace(/\r\n/g, '\n');
const MARKER = '# Meta Lister Platform: git pre-push hook.';
// The version of a copy of this hook (its "devflow-hook-version" line; none means 1). null: some other hook.
export const hookVersion = (text) => (text.includes(MARKER) ? Number(/^# devflow-hook-version: (\d+)$/m.exec(text)?.[1] ?? 1) : null);

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
}

// Where git reads this clone's hooks from, and whether that is where this script installs.
// state: missing | installed | outdated (an older copy of this hook) | different (another hook) | not-a-repo
export function hookStatus(cwd) {
  let common;
  try {
    common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
  } catch {
    try { common = resolve(cwd, git(['rev-parse', '--git-common-dir'], cwd)); } catch { return { state: 'not-a-repo' }; }
  }
  const target = join(common, 'hooks', 'pre-push');
  let hooksPath = '';
  try { hooksPath = git(['config', '--get', 'core.hooksPath'], cwd); } catch { /* not set */ }
  const want = lf(readFileSync(HOOK_SOURCE, 'utf8'));
  const have = existsSync(target) ? lf(readFileSync(target, 'utf8')) : null;
  const older = have !== null && have !== want && hookVersion(have) !== null && hookVersion(have) < hookVersion(want);
  const state = have === null ? 'missing' : have === want ? 'installed' : older ? 'outdated' : 'different';
  return { state, target, hooksPath, want };
}

// Install without printing: { code, state, out | err }. code 0 = installed or already current, 1 = another hook is in
// the way (only --force replaces it), 2 = not a repository or core.hooksPath is set. Never replaces a newer copy.
export function installHook(cwd, { force = false } = {}) {
  const s = hookStatus(cwd);
  if (s.state === 'not-a-repo') return { code: 2, state: s.state, err: `not a git repository: ${cwd}` };
  if (s.hooksPath) {
    return { code: 2, state: s.state, err: `core.hooksPath is set to "${s.hooksPath}", so git does not run hooks from ${join(s.target, '..')}.\n` +
      'Nothing was installed. The owner decides whether to unset core.hooksPath or to install the hook there.' };
  }
  if (s.state === 'installed') return { code: 0, state: s.state, out: `pre-push hook already installed: ${s.target}` };
  if (s.state === 'different' && !force) {
    return { code: 1, state: s.state, err: `A different pre-push hook already exists: ${s.target}\n` +
      'Nothing was changed. Compare it with .claude/git-hooks/pre-push; rerun with --force to replace it.' };
  }
  mkdirSync(join(s.target, '..'), { recursive: true });
  writeFileSync(s.target, s.want, { mode: 0o755 });
  chmodSync(s.target, 0o755);
  const verb = s.state === 'outdated' ? 'replaced (older version)' : s.state === 'different' ? 'replaced' : 'installed';
  return { code: 0, state: s.state, out: `pre-push hook ${verb}: ${s.target}` };
}

function install(cwd, force) {
  const r = installHook(cwd, { force });
  if (r.out) console.log(r.out);
  if (r.err) console.error(r.err);
  return r.code;
}

function sessionStart() {
  let input = {};
  try { if (!process.stdin.isTTY) input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { /* no input */ }
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  let s;
  try { s = hookStatus(cwd); } catch { return; }
  if (s.state === 'not-a-repo' || (s.state === 'installed' && !s.hooksPath)) return;
  const why = s.hooksPath ? `core.hooksPath is set ("${s.hooksPath}"), so git skips it`
    : s.state === 'missing' ? 'it is not installed in this clone'
      : s.state === 'outdated' ? 'the installed copy is an older version' : 'the installed copy differs from .claude/git-hooks/pre-push';
  const text = `[git-hooks] The pre-push hook that refuses pushes to main and rewrites of the shared branches is not active: ${why}. ` +
    'Tell the owner once and ask them to run: ! node .claude/hooks/install-git-hooks.mjs';
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }));
}

function main(argv) {
  if (argv.includes('--session-start')) { sessionStart(); return 0; }
  const k = argv.indexOf('--repo');
  const cwd = resolve(k >= 0 && argv[k + 1] ? argv[k + 1] : process.cwd());
  if (argv.includes('--check')) {
    const s = hookStatus(cwd);
    const ok = s.state === 'installed' && !s.hooksPath;
    console.log(ok ? `installed: ${s.target}` : `${s.state}${s.hooksPath ? ` (core.hooksPath=${s.hooksPath})` : ''}${s.target ? `: ${s.target}` : ''}`);
    return ok ? 0 : 1;
  }
  return install(cwd, argv.includes('--force'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
