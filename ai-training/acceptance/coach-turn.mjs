// @ts-check
// Real acceptance run of the Training Coach: one conversational turn with Claude Code, started
// in this ai-training folder so it loads the Coach's CLAUDE.md and the scoped .claude/settings.json.
// Records each tool call, each permission denial and the reply. Engineers only.
//   node acceptance/coach-turn.mjs <evidence-file.json> <session-id|new> "<what Trainer D says>"
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findClaudeCli } from '../app/lib/provider.mjs';

const AI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [evidenceFile, sessionArg, message] = process.argv.slice(2);
if (!evidenceFile || !sessionArg || !message) throw new Error('usage: coach-turn.mjs <evidence.json> <session-id|new> "<message>"');
const bin = process.env.CLAUDE_BIN || findClaudeCli();
if (!bin) throw new Error('Claude Code CLI not found');

// A clean environment: nothing from the calling session, but the same training home.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|CLAUDE_CODE_(?!GIT_BASH_PATH)|CLAUDE_PID|ANTHROPIC_)/.test(k)));
const fresh = sessionArg === 'new';
const sessionId = fresh ? crypto.randomUUID() : sessionArg;
const args = [
  '-p', message,
  '--output-format', 'stream-json', '--verbose',
  '--setting-sources', 'project,local', // project = this folder's Coach settings; no personal plugins
  '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
  '--permission-mode', 'default', // only what .claude/settings.json allows runs; everything else is refused
  ...(fresh ? ['--session-id', sessionId] : ['--resume', sessionId]),
];
const child = spawn(bin, args, { cwd: AI_DIR, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
let buf = '';
let stderr = '';
/** @type {any[]} */
const events = [];
child.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) { try { events.push(JSON.parse(line)); } catch { /* ignore */ } }
  }
});
child.stderr.on('data', (d) => { stderr += d; });
const code = await new Promise((r) => child.on('close', r));

const toolCalls = [];
const toolResults = new Map();
for (const e of events) {
  if (e.type === 'assistant') for (const b of e.message?.content ?? []) if (b.type === 'tool_use') toolCalls.push({ id: b.id, tool: b.name, input: b.input });
  if (e.type === 'user') for (const b of e.message?.content ?? []) if (b.type === 'tool_result') toolResults.set(b.tool_use_id, { isError: Boolean(b.is_error), output: (typeof b.content === 'string' ? b.content : JSON.stringify(b.content)).slice(0, 1500) });
}
const init = events.find((e) => e.type === 'system' && e.subtype === 'init');
const result = events.find((e) => e.type === 'result');
const turn = {
  at: new Date().toISOString(),
  sessionId: result?.session_id ?? init?.session_id ?? sessionId,
  trainerD: message,
  model: init?.model,
  permissionMode: init?.permissionMode,
  cwd: init?.cwd,
  toolCalls: toolCalls.map((t) => ({ ...t, result: toolResults.get(t.id) })),
  permissionDenials: result?.permission_denials ?? [],
  coach: result?.result ?? null,
  isError: result?.is_error ?? true,
  exitCode: code,
  stderrTail: stderr.slice(-500),
};
const existing = fs.existsSync(evidenceFile) ? JSON.parse(fs.readFileSync(evidenceFile, 'utf8')) : [];
existing.push(turn);
fs.writeFileSync(evidenceFile, JSON.stringify(existing, null, 2));
console.log(`session ${turn.sessionId} model ${turn.model} mode ${turn.permissionMode}`);
for (const t of turn.toolCalls) console.log(`TOOL ${t.tool}: ${JSON.stringify(t.input).slice(0, 300)}${t.result?.isError ? '  [ERROR/DENIED]' : ''}`);
console.log(`DENIALS: ${JSON.stringify(turn.permissionDenials).slice(0, 500)}`);
console.log(`\nCOACH:\n${turn.coach}`);
