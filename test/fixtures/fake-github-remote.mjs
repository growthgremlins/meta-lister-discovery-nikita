#!/usr/bin/env node
// TEST FIXTURE: a stand-in for GitHub's side of git push / fetch / ls-remote in the supervisor tests (issue #62). A
// test sets remote.origin.receivepack and remote.origin.uploadpack to
//   '<node>' '<this file>' <receive-pack|upload-pack> '<state.json>'
// so git runs this instead of git-receive-pack / git-upload-pack on the local bare remote (git appends the remote's
// path, which this resolves first, so a long spelling of the remote names its folder). state.json: { "<service>": [{ "fail": <n>, "message": "<stderr text>", "skip"?: <n>, "cwdBase"?: "<folder>",
// "reject"?: "<reason>" }] }.
// A rule whose cwdBase is set only counts calls made from a checkout of that folder name (git runs this in the caller's
// worktree root, so a fetch from the main checkout and a push from a task worktree can be told apart). The first
// matching rule with skip or fail left is spent by one: while it has skip left the call is served for real, then each
// call fails. A failing call without `reject` writes the message to stderr and exits 1 before the ref exchange, like a
// refused or broken connection. A receive-pack rule with `reject` fails the way GitHub answers a push with its 500:
// the real git receive-pack takes the push, and a proc-receive hook (this file again, in proc-receive mode) prints the
// message lines (git shows them as "remote: ...") and refuses every ref with the reason, so the client prints a real
// " ! [remote rejected] <src> -> <dst> (<reason>)" line and updates nothing. Otherwise it runs the real git service, so
// the push or fetch happens for real. Every call is logged.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [service, stateFile, ...rest] = process.argv.slice(2);
if (service === 'proc-receive') procReceive(process.env.FAKE_REMOTE_REJECT ?? 'rejected', process.env.FAKE_REMOTE_MESSAGE ?? '');
else serve();

function serve() {
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
  const cwdBase = path.basename(process.cwd());
  const rule = (state[service] ?? []).find((r) => ((r.skip ?? 0) > 0 || r.fail > 0) && (!r.cwdBase || r.cwdBase === cwdBase));
  const skipped = Boolean(rule && (rule.skip ?? 0) > 0);
  const failed = Boolean(rule) && !skipped;
  appendFileSync(`${stateFile}.log`, `${JSON.stringify({ ts: Date.now(), service, cwdBase, failed })}\n`);
  if (rule) {
    if (skipped) rule.skip -= 1;
    else rule.fail -= 1;
    writeFileSync(stateFile, JSON.stringify(state, null, 2));
  }
  if (failed && !(rule.reject && service === 'receive-pack')) {
    process.stderr.write(`${rule.message}\n`);
    process.exit(1);
  }
  // GitHub serves its repository however the client spells the URL: the path git appended, resolved (a test's long
  // spelling of the remote, with many "." segments, names the short folder; the real service refuses a path of 260
  // characters or more on Windows).
  const args = [service, ...rest.slice(0, -1), ...rest.slice(-1).map((p) => path.resolve(p))];
  const env = { ...process.env };
  if (failed) {
    const hooks = `${stateFile}.hooks`;
    mkdirSync(hooks, { recursive: true });
    writeFileSync(path.join(hooks, 'proc-receive'), '#!/bin/sh\nexec "$FAKE_REMOTE_NODE" "$FAKE_REMOTE_SCRIPT" proc-receive\n', { mode: 0o755 });
    const fwd = (p) => p.split(path.sep).join('/');
    args.unshift('-c', 'receive.procReceiveRefs=refs/', '-c', `core.hooksPath=${fwd(hooks)}`);
    Object.assign(env, { FAKE_REMOTE_NODE: fwd(process.execPath), FAKE_REMOTE_SCRIPT: fwd(fileURLToPath(import.meta.url)),
      FAKE_REMOTE_REJECT: rule.reject, FAKE_REMOTE_MESSAGE: rule.message });
  }
  const r = spawnSync('git', args, { stdio: 'inherit', env });
  process.exit(r.status ?? 1);
}

/**
 * git's proc-receive hook protocol (githooks(5)) in pkt-lines: the version negotiation, then the commands
 * "<old> <new> <ref>" up to a flush; the answer "ng <ref> <reason>" for each, then a flush. No features are asked for,
 * so no push options follow.
 */
function procReceive(reason, message) {
  const pkt = (s) => { const b = Buffer.from(s); return Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, '0')), b]); };
  const FLUSH = Buffer.from('0000');
  const refs = [];
  let phase = 0; // 0: version negotiation, 1: commands
  let buf = Buffer.alloc(0);
  const onFlush = () => {
    if (phase === 0) { writeSync(1, Buffer.concat([pkt('version=1\n'), FLUSH])); phase = 1; return; }
    if (message) writeSync(2, `${message}\n`);
    writeSync(1, Buffer.concat([...refs.map((ref) => pkt(`ng ${ref} ${reason}\n`)), FLUSH]));
    process.exit(0);
  };
  process.stdin.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4) {
      const n = parseInt(buf.subarray(0, 4).toString(), 16);
      if (n === 0) { buf = buf.subarray(4); onFlush(); continue; }
      if (buf.length < n) return;
      const line = buf.subarray(4, n).toString().replace(/\n$/, '');
      buf = buf.subarray(n);
      if (phase === 1) refs.push(line.split(' ')[2]);
    }
  });
  process.stdin.on('end', () => process.exit(phase === 1 ? 1 : 0));
}
