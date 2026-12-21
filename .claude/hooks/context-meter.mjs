#!/usr/bin/env node
// Context meter for Claude Code (Meta Lister Platform dev workflow).
//   node context-meter.mjs statusline   <- statusLine command (stdin: status line JSON)
//   node context-meter.mjs hook         <- PostToolUse / UserPromptSubmit hook (stdin: hook JSON)
//   node context-meter.mjs tokens <transcript.jsonl> [--sidechain]   <- print the count (for tests)
// Occupied context = input + cache_creation + cache_read tokens of the latest main-thread
// assistant message. Thresholds (env overrides): warn 250k, handoff 300k, ceiling 300k, the same for every agent, ops
// included. Owner 2026-12-07 (#359): "drop the 100k handoff. do it at 300k": a fresh session already starts near 80k,
// so a 100k handoff left room for a few reads. At 300k the ceiling notice asks for the handoff, and Claude Code compacts
// there (autoCompactWindow). Earlier: warn 80k, handoff 100k; ops 130k/150k (2026-11-09).
// After a compaction, and before the first reply following it, the size is unknown (not the old one).
// Inside a subagent (hook input has agent_id) the subagent's own transcript is measured, and its notices are
// tracked apart from the parent's; without that transcript a subagent gets no notice at all.
// The hook only ADVISES the model through additionalContext; it never stops a tool or a session.
import { readFileSync, writeFileSync, mkdirSync, openSync, readSync, fstatSync, closeSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const num = (v, d) => (Number(v) > 0 ? Number(v) : d);
const T = {
  warn: num(process.env.CLAUDE_CTX_WARN, 250000),
  handoff: num(process.env.CLAUDE_CTX_HANDOFF, 300000),
  ceiling: num(process.env.CLAUDE_CTX_CEILING, 300000),
};
// Per-agent-type thresholds; none today (ops had its own until #359).
const ROLE_T = {};
// The thresholds for a subagent type (hook input agent_type); everyone else gets T.
export const thresholds = (agentType) => ROLE_T[agentType] ?? T;
const STATE_DIR = process.env.CLAUDE_CTX_STATE_DIR ?? join(tmpdir(), 'claude-context-meter');

function readStdin() {
  try { return JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { return {}; }
}

// Read only the tail of a possibly large transcript. sidechain=true also counts sidechain lines (every line of a
// subagent's own transcript is one).
export function tokensFromTranscript(path, { sidechain = false } = {}) {
  if (!path) return null;
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(size, 4 * 1024 * 1024);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      const boundary = l.includes('"compact_boundary"');
      if (!boundary && (!l.includes('"usage"') || !l.includes('"assistant"'))) continue;
      let j; try { j = JSON.parse(l); } catch { continue; }
      if (j.isSidechain && !sidechain) continue;
      // A compaction newer than any reply: the old size no longer applies.
      if (j.type === 'system' && j.subtype === 'compact_boundary') return null;
      if (j.type !== 'assistant' || !j.message?.usage) continue;
      const u = j.message.usage;
      const n = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      if (n > 0) return n; // zero usage = a synthetic message (e.g. an API error notice), not a real call
    }
    return null;
  } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
}

// Prefer the status line's own context fields when present; fall back to the transcript.
export function tokensFromStatus(input) {
  const cu = input?.context_window?.current_usage;
  if (cu && typeof cu === 'object') {
    const n = (cu.input_tokens ?? 0) + (cu.cache_creation_input_tokens ?? 0) + (cu.cache_read_input_tokens ?? 0);
    if (n > 0) return n;
  }
  return tokensFromTranscript(input?.transcript_path);
}

export function level(n, t = T) {
  if (n == null) return 'unknown';
  if (n >= t.ceiling) return 'ceiling';
  if (n >= t.handoff) return 'handoff';
  if (n >= t.warn) return 'warn';
  return 'ok';
}

const k = (n) => (n == null ? '?' : `${Math.round(n / 1000)}k`);

export const MESSAGES = {
  warn: (n, t = T) => `[context-meter] Context is at ${k(n)} tokens (warn ${k(t.warn)}, handoff target ${k(t.handoff)}). ` +
    `Plan to reach a safe stopping point: finish the current step, commit, and avoid starting large new reads.`,
  handoff: (n, t = T) => `[context-meter] Context is at ${k(n)} tokens, at or past the ${k(t.handoff)} handoff target. ` +
    `Finish only the safe in-flight step (never abandon uncommitted work or interrupt a running critical operation), ` +
    `then run the /task-handoff skill: it records issue, branch, commit, modified files, real test results, blockers and the exact next action. ` +
    `Then tell the owner to start a fresh session and run /recover.`,
  ceiling: (n, t = T) => `[context-meter] HARD CEILING: context is at ${k(n)} tokens (ceiling ${k(t.ceiling)}). ` +
    `Do not start any new work. Commit or stash-to-branch what is in flight, write the /task-handoff now, and stop.`,
};

function statusline() {
  const input = readStdin();
  const n = tokensFromStatus(input);
  const lv = level(n);
  const color = { ok: 32, warn: 33, handoff: 35, ceiling: 31, unknown: 90 }[lv];
  const tag = { ok: '', warn: ' WARN', handoff: ' HANDOFF', ceiling: ' CEILING' }[lv] ?? '';
  let branch = '';
  try {
    branch = execFileSync('git', ['-C', input?.workspace?.current_dir ?? input?.cwd ?? '.', 'branch', '--show-current'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500 }).trim();
  } catch { /* not a repo */ }
  const model = input?.model?.display_name ?? '';
  process.stdout.write(`\x1b[${color}mctx ${k(n)}/${k(T.handoff)}${tag}\x1b[0m` +
    (branch ? ` | ${branch}` : '') + (model ? ` | ${model}` : '') + '\n');
}

// A subagent's own transcript. Observed layout (Claude Code 2.1.319): the main transcript is
// <project dir>/<session id>.jsonl and a subagent's is <project dir>/<session id>/subagents/agent-<agent id>.jsonl.
export function subagentTranscript(input) {
  if (!input?.agent_id) return null;
  const candidates = [input.agent_transcript_path];
  if (input.transcript_path && input.session_id) {
    candidates.push(join(dirname(input.transcript_path), String(input.session_id), 'subagents', `agent-${input.agent_id}.jsonl`));
  }
  if (/(?:^|[\\/])agent-[^\\/]+\.jsonl$/.test(String(input.transcript_path ?? ''))) candidates.push(input.transcript_path);
  return candidates.find((p) => typeof p === 'string' && p && existsSync(p)) ?? null;
}

const SUBAGENT_NOTE = ' You are a subagent: put the handoff in your final report to the session that started you, instead of asking the owner.';

function hook() {
  const input = readStdin();
  const sub = Boolean(input.agent_id);
  const transcript = sub ? subagentTranscript(input) : input.transcript_path;
  if (sub && !transcript) return; // never judge a subagent by its parent's context
  const n = tokensFromTranscript(transcript, { sidechain: sub });
  const t = sub ? thresholds(input.agent_type) : T;
  const lv = level(n, t);
  if (lv === 'ok' || lv === 'unknown') return;
  // Announce each level once per session (each subagent apart), except the ceiling, which repeats every time.
  const sid = (String(input.session_id ?? 'unknown') + (sub ? `-agent-${input.agent_id}` : '')).replace(/[^A-Za-z0-9_-]/g, '_');
  const file = join(STATE_DIR, `${sid}.json`);
  let seen = {};
  try { seen = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first time */ }
  if (lv !== 'ceiling' && seen[lv]) return;
  seen[lv] = true;
  try { mkdirSync(STATE_DIR, { recursive: true }); writeFileSync(file, JSON.stringify(seen)); } catch { /* advise anyway */ }
  const event = input.hook_event_name ?? 'PostToolUse';
  const text = MESSAGES[lv](n, t) + (sub && lv !== 'warn' ? SUBAGENT_NOTE : '');
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }));
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
const mode = isMain ? process.argv[2] : undefined;
if (mode === 'statusline') statusline();
else if (mode === 'hook') hook();
else if (mode === 'tokens') console.log(tokensFromTranscript(process.argv[3], { sidechain: process.argv[4] === '--sidechain' }));
