#!/usr/bin/env node
// PostToolUse hook (.claude/settings.json): a cheap reminder to push a safe checkpoint.
// At most once per 10 minutes per session, when the session's folder is on a task branch (task/...) and either
//   - there are uncommitted changes and the last commit is older than 15 minutes, or
//   - the oldest commit not on the upstream (or on origin/<base> when there is no upstream) is older than 15 minutes,
// it adds one line of context: run node scripts/dev/task.mjs checkpoint. Git runs at most once a minute per session.
// It only advises; it never blocks. Uses the hook input's cwd only (no cwd: no nudge). State: CLAUDE_NUDGE_STATE_DIR.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const NUDGE_EVERY_MS = 10 * 60_000;
export const CHECK_EVERY_MS = 60_000;
export const OLDER_THAN_MS = 15 * 60_000;
const STATE_DIR = process.env.CLAUDE_NUDGE_STATE_DIR ?? join(tmpdir(), 'claude-checkpoint-nudge');

function git(cwd, args) {
  try { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim(); }
  catch { return null; }
}

// Pure decision from facts (tests): { branch, dirty, headTime, oldestUnpushedTime, unpushed } in ms since epoch.
export function nudgeText(f, now) {
  if (!f.branch || !f.branch.startsWith('task/')) return null;
  const parts = [];
  if (f.dirty && f.headTime && now - f.headTime > OLDER_THAN_MS) parts.push('uncommitted changes');
  if (f.unpushed > 0 && f.oldestUnpushedTime && now - f.oldestUnpushedTime > OLDER_THAN_MS) parts.push(`${f.unpushed} unpushed commit(s)`);
  if (!parts.length) return null;
  return `[checkpoint] ${f.branch} has ${parts.join(' and ')} older than 15 minutes. When the current step is safe, run ` +
    '`node scripts/dev/task.mjs checkpoint "<what changed>"` to commit and push it (another computer can then recover it).';
}

export function facts(cwd) {
  const branch = git(cwd, ['branch', '--show-current']);
  if (!branch || !branch.startsWith('task/')) return { branch };
  const dirty = Boolean(git(cwd, ['status', '--porcelain']));
  const headTime = Number(git(cwd, ['log', '-1', '--format=%ct']) || 0) * 1000;
  let range = git(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']) ? '@{u}..HEAD' : null;
  if (!range) {
    let base = 'main';
    try { base = process.env.DREIDAS_BASE || JSON.parse(readFileSync(join(cwd, '.github', 'devflow.json'), 'utf8')).base || 'main'; } catch { /* default */ }
    range = `origin/${base}..HEAD`;
  }
  const times = (git(cwd, ['log', '--format=%ct', range]) ?? '').split('\n').filter(Boolean).map((t) => Number(t) * 1000);
  return { branch, dirty, headTime, unpushed: times.length, oldestUnpushedTime: times.length ? Math.min(...times) : 0 };
}

export function hook(input, now = Date.now()) {
  if (!input?.cwd) return null;
  const sid = String(input.session_id ?? 'unknown').replace(/[^A-Za-z0-9_-]/g, '_') + (input.agent_id ? `-agent-${String(input.agent_id).replace(/[^A-Za-z0-9_-]/g, '_')}` : '');
  const file = join(STATE_DIR, `${sid}.json`);
  let state = {};
  try { state = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first call */ }
  if (now - (state.nudgedAt ?? 0) < NUDGE_EVERY_MS || now - (state.checkedAt ?? 0) < CHECK_EVERY_MS) return null;
  const text = nudgeText(facts(input.cwd), now);
  state.checkedAt = now;
  if (text) state.nudgedAt = now;
  try { mkdirSync(STATE_DIR, { recursive: true }); writeFileSync(file, JSON.stringify(state)); } catch { /* advise anyway */ }
  return text;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let input = {};
  try { input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { /* no input */ }
  let text = null;
  try { text = hook(input); } catch { /* never break a tool call */ }
  if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: input.hook_event_name ?? 'PostToolUse', additionalContext: text } }));
}
