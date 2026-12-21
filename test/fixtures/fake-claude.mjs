#!/usr/bin/env node
// Deterministic stand-in for claude.exe in the supervisor tests (test/devflow.supervisor.test.ts). It never contacts
// anything. It reads the scenario file named by FAKE_CLAUDE_SCENARIO (JSON), picks the entry for this invocation by
// "<task>/<role>/<purpose>/<attempt>/<run>" (then shorter keys, then "*/<role>/<purpose>", "*/<role>"), logs the
// invocation as one JSON line to FAKE_CLAUDE_LOG, and writes stream-json lines to stdout like `claude -p
// --output-format stream-json --verbose` does: system/init, optional rate_limit_event, then a result line.
//
// Scenario entry fields (all optional):
//   sleepMs        wait before doing the work
//   holdFile       then wait until this file exists (relative to the scenario file's folder), at most holdMs (default
//                  120 s), streaming a status line every second like a live session
//   hang           after init, hang forever (a stalled session)
//   newSessionOnResume  on --resume, report a different session id in init (observed on the real CLI)
//   noInit         write no init line (a session that died while starting)
//   model          model name to report in init
//   rateLimit      {status, utilization, resetsInSec | resetsAt}: emit a rate_limit_event
//   write          [{file, content}] files to write in the cwd; commit (string) commits them with that message
//   rm             [file] files to git rm (committed with `commit`)
//   noCommit       builder default: do not commit the default work file
//   detach         {pidFile, release}: right after init, start a shell (paths relative to the scenario file's folder)
//                  that starts a detached grandchild and then waits for the release file. The grandchild writes its pid
//                  to pidFile and idles until it is killed. The shell exits once release exists, which orphans the
//                  grandchild (test/devflow.process-cleanup.test.ts, task dev-64). While the shell runs, a status
//                  line goes out every second (a session running a tool), so `hang` goes quiet only after it exited.
//                  The grandchild is truly detached on every platform: nothing of the session's own tree kill reaches
//                  it once the shell has exited (proc.mjs killTree), so only the step cleanup can kill it (task dev-66).
//                  Windows: cmd `start "" /b` (taskkill /T walks ParentProcessId, and the shell that was its parent is
//                  gone). POSIX: a background job of a non-interactive sh stays in the session's process group, which
//                  killTree kills as a whole, so the shell's waiting process starts the grandchild itself with
//                  `detached: true` (setsid: a session and process group of its own) and then waits for the release
//   cli            [[args...]] run the supervisor CLI with these args (as a coordinator would)
//   exit           exit with this code without a result line (a crash); stderr text is written first
//   stderr         text written to stderr
//   result         fields merged into the result line (subtype, is_error, result, api_error_status, ...)
//   output         the structured output (default: a success value for the role)
//   outputInText   put the output in a fenced json block in result text instead of structured_output
//   noOutput       leave structured_output out
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
// Helper modes for `detach`: the grandchild (writes its pid, then idles) and the shell's wait for the release file.
if (argv[0] === '--fake-grandchild') {
  writeFileSync(argv[1], String(process.pid));
  setInterval(() => {}, 1 << 30);
  await new Promise(() => {});
}
if (argv[0] === '--fake-wait') {
  // `--fake-wait <release> --spawn-detached <pidFile>` (POSIX): first the grandchild, in a session of its own
  if (argv[2] === '--spawn-detached') {
    const g = spawn(process.execPath, [fileURLToPath(import.meta.url), '--fake-grandchild', argv[3]], { detached: true, stdio: 'ignore' });
    g.unref();
  }
  const end = Date.now() + 600_000;
  while (!existsSync(argv[1]) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  process.exit(0);
}
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const role = opt('--agent') ?? 'unknown';
const resumeId = opt('--resume');
const sessionArg = opt('--session-id');
const prompt = argv[argv.length - 1];
const env = process.env;
const task = env.CLAUDE_SUPERVISED_TASK || '-';
const purpose = env.CLAUDE_SUPERVISED_PURPOSE || '-';
const attempt = env.CLAUDE_SUPERVISED_ATTEMPT ?? '0';
const run = env.CLAUDE_SUPERVISED_RUN ?? '1';
const scenario = env.FAKE_CLAUDE_SCENARIO && existsSync(env.FAKE_CLAUDE_SCENARIO)
  ? JSON.parse(readFileSync(env.FAKE_CLAUDE_SCENARIO, 'utf8')) : {};
const keys = [`${task}/${role}/${purpose}/${attempt}/${run}`, `${task}/${role}/${purpose}/${attempt}`, `${task}/${role}/${purpose}`,
  `${task}/${role}`, `*/${role}/${purpose}/${attempt}`, `*/${role}/${purpose}`, `*/${role}`];
const action = keys.map((k) => scenario[k]).find(Boolean) ?? {};
const sessionId = resumeId ? (action.newSessionOnResume ? randomUUID() : resumeId) : (sessionArg ?? randomUUID());
const cwd = process.cwd();

if (env.FAKE_CLAUDE_LOG) {
  appendFileSync(env.FAKE_CLAUDE_LOG, JSON.stringify({
    ts: Date.now(), pid: process.pid, role, task, purpose, attempt: Number(attempt), run: Number(run), argv, cwd, prompt,
    sessionId, resumed: Boolean(resumeId), step: env.CLAUDE_SUPERVISED_STEP, stateDir: env.CLAUDE_SUPERVISED_STATE_DIR,
    temp: env.TEMP, tmp: env.TMP, tmpdir: env.TMPDIR, programEnv: Object.keys(env).filter((k) => /^CLAUDE_PROGRAM_/i.test(k)),
  }) + '\n');
}

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A live session keeps streaming while a tool runs; git on a loaded Windows machine (every process start scanned) can
// take many seconds per command, so a status line goes out every second until it ends: only `hang` is a quiet session.
const git = async (...args) => {
  const beat = setInterval(() => emit({ type: 'system', subtype: 'status', session_id: sessionId, status: `git ${args[0]}` }), 1000);
  try {
    const r = await new Promise((resolve) => {
      const c = spawn('git', args, { cwd, windowsHide: true });
      let out = '';
      let err = '';
      c.stdout.on('data', (d) => { out += d; });
      c.stderr.on('data', (d) => { err += d; });
      c.on('error', (e) => resolve({ code: -1, out, err: String(e.message) }));
      c.on('close', (code) => resolve({ code, out, err }));
    });
    if (r.code !== 0) throw new Error(`fake-claude: git ${args.join(' ')} failed: ${r.err}`);
    return r.out.trim();
  } finally {
    clearInterval(beat);
  }
};

if (!action.noInit) emit({ type: 'system', subtype: 'hook_started', hook_name: 'SessionStart' });
if (!action.noInit) emit({
  type: 'system', subtype: 'init', session_id: sessionId, model: action.model ?? opt('--model'), cwd,
  permissionMode: opt('--permission-mode'), tools: ['Read', 'Bash', 'StructuredOutput'], mcp_servers: [],
  agents: ['builder', 'reviewer', 'qa', 'coordinator'],
});
if (action.rateLimit) {
  const rl = action.rateLimit;
  const resetsAt = rl.resetsAt ?? Math.floor(Date.now() / 1000) + (rl.resetsInSec ?? 3600);
  emit({ type: 'rate_limit_event', rate_limit_info: {
    status: rl.status ?? 'allowed', resetsAt, rateLimitType: 'seven_day', overageStatus: 'rejected',
    unifiedWindows: { seven_day: { utilization: rl.utilization ?? 0.5, resetsAt, status: rl.status ?? 'allowed' } },
  } });
}
emit({ type: 'assistant', session_id: sessionId, message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } });
if (action.detach) {
  const rel = (f) => path.resolve(path.dirname(env.FAKE_CLAUDE_SCENARIO ?? path.join(cwd, 'x')), f);
  const me = fileURLToPath(import.meta.url);
  const q = (a) => `"${a}"`;
  const grand = `${q(process.execPath)} ${q(me)} --fake-grandchild ${q(rel(action.detach.pidFile))}`;
  const wait = `${q(process.execPath)} ${q(me)} --fake-wait ${q(rel(action.detach.release))}`;
  // cmd: `start "" /b` runs the grandchild without waiting for it. sh: the waiting process starts the grandchild in a
  // session and process group of its own (a background job `&` would stay in the session's group: see `detach`)
  const line = process.platform === 'win32' ? `start "" /b ${grand} & ${wait}` : `${wait} --spawn-detached ${q(rel(action.detach.pidFile))}`;
  const shell = spawn(line, { shell: true, cwd, stdio: 'ignore', windowsHide: true });
  const beat = setInterval(() => emit({ type: 'system', subtype: 'status', session_id: sessionId, status: 'shell running' }), 1000);
  beat.unref();
  shell.on('error', () => clearInterval(beat));
  shell.on('exit', () => { clearInterval(beat); emit({ type: 'system', subtype: 'status', session_id: sessionId, status: 'shell exited' }); });
  shell.unref();
}
if (action.sleepMs) await sleep(action.sleepMs);
if (action.holdFile) {
  const file = path.resolve(path.dirname(env.FAKE_CLAUDE_SCENARIO ?? path.join(cwd, 'x')), action.holdFile);
  const end = Date.now() + (action.holdMs ?? 120_000);
  for (let beat = 0; !existsSync(file) && Date.now() < end; beat = (beat + 1) % 10) {
    if (beat === 0) emit({ type: 'system', subtype: 'status', session_id: sessionId, status: 'holding' });
    await sleep(100);
  }
}
if (action.hang) {
  setInterval(() => {}, 1 << 30);
  await new Promise(() => {});
}

let commit = null;
if (role === 'builder' && !action.write && !action.rm && !action.noCommit && action.exit === undefined && !action.output) {
  mkdirSync(path.join(cwd, 'work'), { recursive: true });
  appendFileSync(path.join(cwd, 'work', `${task}.txt`), `${purpose} ${attempt} ${run}\n`);
  await git('add', '--', `work/${task}.txt`);
  emit({ type: 'assistant', session_id: sessionId, message: { role: 'assistant', content: [{ type: 'text', text: 'staged, committing' }] } });
  await git('commit', '-q', '-m', `feat: ${task} ${purpose} ${attempt}`);
  commit = await git('rev-parse', 'HEAD');
}
for (const w of action.write ?? []) {
  mkdirSync(path.dirname(path.join(cwd, w.file)), { recursive: true });
  writeFileSync(path.join(cwd, w.file), w.content ?? '');
}
for (const f of action.rm ?? []) await git('rm', '-q', '--', f);
if (action.commit) {
  for (const w of action.write ?? []) await git('add', '--', w.file);
  await git('commit', '-q', '-m', action.commit);
  commit = await git('rev-parse', 'HEAD');
}
const SUPERVISOR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.claude', 'supervisor', 'supervisor.mjs');
for (const args of action.cli ?? []) {
  const r = spawnSync(process.execPath, [SUPERVISOR, ...args], { cwd, encoding: 'utf8', env });
  emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: `${r.stdout}${r.stderr}` }] } });
}
if (action.stderr) process.stderr.write(action.stderr);
if (action.exit !== undefined) process.exit(action.exit);

const defaults = {
  builder: { status: 'done', summary: 'fake build', commits: commit ? [commit] : [], tests: [{ command: 'fake test', exitCode: 0, summary: 'Tests 1 passed (1)' }],
    buildLogEntry: `## fake · ${task} → ${purpose} ${attempt}\n- **Built:** fake work for ${task}.`, followUps: [] },
  reviewer: { verdict: 'APPROVE', findings: [], checked: ['fake diff'] },
  qa: { verdict: 'PASS', commands: [{ command: 'fake test', exitCode: 0, summary: 'Tests 1 passed (1)' }], failures: [], skipped: [], notes: '' },
  coordinator: { summary: `fake coordinator ${purpose}`, tasksAdded: [], tasksChanged: [], ownerEscalations: [] },
};
const output = action.output ?? defaults[role] ?? {};
const result = {
  type: 'result', subtype: 'success', is_error: false, num_turns: 3, total_cost_usd: 0.01, session_id: sessionId,
  result: 'done', structured_output: output, terminal_reason: 'completed', stop_reason: 'end_turn', permission_denials: [],
  ...(action.result ?? {}),
};
if (action.outputInText) { delete result.structured_output; result.result = 'Result:\n```json\n' + JSON.stringify(output, null, 2) + '\n```\n'; }
if (action.noOutput) delete result.structured_output;
emit(result);
process.exit(action.exitCode ?? (result.is_error ? 1 : 0));
