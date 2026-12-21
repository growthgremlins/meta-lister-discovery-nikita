#!/usr/bin/env node
// SessionStart hook (.claude/settings.json). Fast and quiet:
//   1. installs the git pre-push hook when it is missing or an older copy of it (never --force: another hook in the
//      way is only reported);
//   2. adds `node scripts/dev/task.mjs status --brief` (all active work across computers) to the session's context.
// No network when gh is missing, not signed in, or slow (DEVFLOW_STATUS_TIMEOUT_MS, default 8000); DEVFLOW_NO_STATUS=1
// skips step 2. Output: one JSON object with additionalContext, or nothing.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installHook } from './install-git-hooks.mjs';

export function sessionStartText(cwd, { status = true, timeout = Number(process.env.DEVFLOW_STATUS_TIMEOUT_MS) || 8000 } = {}) {
  const lines = [];
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', windowsHide: true, timeout: 5000 });
  if (top.status !== 0) return '';
  const root = resolve(top.stdout.trim());

  let r;
  try { r = installHook(root); } catch (e) { r = { code: 2, err: String(e?.message ?? e) }; }
  if (r.code === 0 && r.state !== 'installed') lines.push(`[git-hooks] ${r.out}`);
  if (r.code !== 0) {
    lines.push(`[git-hooks] The pre-push hook is not active: ${String(r.err ?? '').split('\n')[0]} ` +
      'Tell a founder once; they decide (! node .claude/hooks/install-git-hooks.mjs --force replaces another hook).');
  }

  const task = join(root, 'scripts', 'dev', 'task.mjs');
  if (status && existsSync(task)) {
    const gh = process.env.DEVFLOW_FAKE_GH ? { status: 0 } : spawnSync('gh', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    if (gh.status === 0) {
      const s = spawnSync(process.execPath, [task, 'status', '--brief'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout });
      if (s.status === 0 && s.stdout.trim()) lines.push(s.stdout.trim());
    }
  }
  if (lines.length) lines.push('[devflow] Lifecycle: CONTRIBUTING.md. Claim work with node scripts/dev/task.mjs start <issue#>; check overlap before editing shared files.');
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let input = {};
  try { if (!process.stdin.isTTY) input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { /* no input */ }
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  let text = '';
  try { text = sessionStartText(cwd, { status: process.env.DEVFLOW_NO_STATUS !== '1' }); } catch { /* never break a session start */ }
  if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }));
}
