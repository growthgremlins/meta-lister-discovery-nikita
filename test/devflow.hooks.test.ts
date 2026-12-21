import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * The Claude Code dev-workflow scripts in .claude/hooks (context meter, guard, handoff draft), run as real child
 * processes with mock stdin or the guard's `check` CLI, exactly as Claude Code would run them. Scratch folders are
 * named meta-lister-* so test/setup/temp-cleanup.ts removes them.
 */
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HOOKS = path.join(ROOT, '.claude', 'hooks');
const METER = path.join(HOOKS, 'context-meter.mjs');
const GUARD = path.join(HOOKS, 'guard.mjs');
const HANDOFF = path.join(HOOKS, 'handoff-draft.mjs');

type Run = { status: number | null; stdout: string; stderr: string };
function run(script: string, args: string[], opts: { input?: string; env?: Record<string, string>; cwd?: string } = {}): Run {
  const r = spawnSync(process.execPath, [script, ...args], {
    input: opts.input ?? '',
    encoding: 'utf8',
    cwd: opts.cwd ?? ROOT,
    env: { ...process.env, ...opts.env },
    timeout: 30_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=devflow-test', '-c', 'user.email=devflow@test.invalid', ...args],
    { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

const scratch = (tag: string) => mkdtempSync(path.join(tmpdir(), `meta-lister-devflow-${tag}-`));
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

// ---- context meter -----------------------------------------------------------------------------
const usage = (n: number) => ({ input_tokens: 5, cache_creation_input_tokens: 995, cache_read_input_tokens: n - 1000 });
const mainReply = (n: number) => JSON.stringify({ type: 'assistant', isSidechain: false, message: { role: 'assistant', usage: usage(n) } });
const sideReply = (n: number) => JSON.stringify({ type: 'assistant', isSidechain: true, message: { role: 'assistant', usage: usage(n) } });
const userLine = JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content: 'next' } });
const compactLine = JSON.stringify({ type: 'system', subtype: 'compact_boundary', isSidechain: false, compactMetadata: { trigger: 'auto' } });

function transcriptFile(dir: string, name: string, lines: string[]): string {
  const p = path.join(dir, `${name}.jsonl`);
  writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

describe('context meter', () => {
  let dir: string;
  beforeAll(() => { dir = scratch('meter'); });

  function hook(transcript: string, sessionId: string, event = 'PostToolUse', env: Record<string, string> = {}) {
    const r = run(METER, ['hook'], {
      input: JSON.stringify({ session_id: sessionId, transcript_path: transcript, hook_event_name: event }),
      env: { CLAUDE_CTX_STATE_DIR: path.join(dir, 'state'), ...env },
    });
    expect(r.status).toBe(0);
    return r.stdout ? (JSON.parse(r.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }).hookSpecificOutput : null;
  }

  it('counts the latest main-thread reply and ignores sidechain lines', () => {
    const t = transcriptFile(dir, 'side', [mainReply(50_000), userLine, mainReply(79_000), sideReply(200_000), userLine]);
    expect(run(METER, ['tokens', t]).stdout.trim()).toBe('79000');
  });

  // Owner 2026-12-07 (#359): "drop the 100k handoff. do it at 300k". The handoff is the 300k ceiling; warn at 250k.
  it.each([
    [100_000, null],
    [249_000, null],
    [250_000, 'warn'],
    [299_000, 'warn'],
    [300_000, 'ceiling'],
  ])('%i tokens -> %s', (n, expected) => {
    const t = transcriptFile(dir, `level-${n}`, [mainReply(1000), mainReply(n), sideReply(10)]);
    const out = hook(t, `level-${n}`);
    if (expected === null) { expect(out).toBeNull(); return; }
    expect(out?.hookEventName).toBe('PostToolUse');
    const text = out?.additionalContext ?? '';
    expect(text).toContain(`[context-meter]`);
    expect(text).toContain(`${Math.round(n / 1000)}k tokens`);
    if (expected === 'warn') expect(text).toContain('handoff target 300k');
    if (expected === 'ceiling') expect(text).toContain('HARD CEILING');
    if (expected === 'ceiling') expect(text).toContain('/task-handoff');
  });

  it('announces warn and handoff once per session, and repeats the ceiling', () => {
    const warn = transcriptFile(dir, 'once-warn', [mainReply(255_000)]);
    expect(hook(warn, 'once')).not.toBeNull();
    expect(hook(warn, 'once')).toBeNull();
    expect(hook(warn, 'another-session')).not.toBeNull();

    // A handoff below the ceiling exists only through CLAUDE_CTX_HANDOFF.
    const handoff = transcriptFile(dir, 'once-handoff', [mainReply(110_000)]);
    const low = { CLAUDE_CTX_WARN: '80000', CLAUDE_CTX_HANDOFF: '100000' };
    expect(hook(handoff, 'once', 'UserPromptSubmit', low)?.additionalContext).toContain('100k handoff target');
    expect(hook(handoff, 'once', 'PostToolUse', low)).toBeNull();

    const ceiling = transcriptFile(dir, 'once-ceiling', [mainReply(305_000)]);
    expect(hook(ceiling, 'once')?.additionalContext).toContain('HARD CEILING');
    expect(hook(ceiling, 'once')?.additionalContext).toContain('HARD CEILING');
  });

  it('treats the size as unknown after a compaction, and skips zero-usage synthetic replies', () => {
    const compacted = transcriptFile(dir, 'compacted', [mainReply(160_000), compactLine, userLine]);
    expect(run(METER, ['tokens', compacted]).stdout.trim()).toBe('null');
    expect(hook(compacted, 'compacted')).toBeNull();

    const afterCompact = transcriptFile(dir, 'after-compact', [mainReply(160_000), compactLine, mainReply(30_000)]);
    expect(run(METER, ['tokens', afterCompact]).stdout.trim()).toBe('30000');

    const synthetic = JSON.stringify({ type: 'assistant', isSidechain: false, message: { usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } });
    const withError = transcriptFile(dir, 'synthetic', [mainReply(90_000), synthetic]);
    expect(run(METER, ['tokens', withError]).stdout.trim()).toBe('90000');
  });

  it('statusline uses context_window.current_usage, then falls back to the transcript', () => {
    const cwd = scratch('statusline'); // not a git repo, so no branch is shown
    const fromStatus = run(METER, ['statusline'], {
      input: JSON.stringify({
        cwd, model: { display_name: 'Opus' },
        context_window: { current_usage: { input_tokens: 10, cache_creation_input_tokens: 990, cache_read_input_tokens: 101_000 } },
      }),
    });
    expect(fromStatus.status).toBe(0);
    expect(fromStatus.stdout).toContain('\x1b[32m');
    expect(stripAnsi(fromStatus.stdout).trim()).toBe('ctx 102k/300k | Opus');

    const t = transcriptFile(dir, 'statusline', [mainReply(301_000)]);
    const fromTranscript = run(METER, ['statusline'], {
      input: JSON.stringify({ cwd, transcript_path: t, context_window: { current_usage: null } }),
    });
    expect(fromTranscript.stdout).toContain('\x1b[31m');
    expect(stripAnsi(fromTranscript.stdout).trim()).toBe('ctx 301k/300k CEILING');

    const ok = run(METER, ['statusline'], {
      input: JSON.stringify({ cwd, context_window: { current_usage: { input_tokens: 260_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }),
    });
    expect(ok.stdout).toContain('\x1b[33m');
    expect(stripAnsi(ok.stdout).trim()).toBe('ctx 260k/300k WARN');
  });

  it('inside a subagent, measures its own transcript and keeps its notices apart from the parent', () => {
    // Layout observed with Claude Code 2.1.319: <project>/<session>.jsonl and <project>/<session>/subagents/agent-<id>.jsonl
    const proj = scratch('subagent');
    const sid = 'sess-sub';
    const main = transcriptFile(proj, sid, [mainReply(262_000)]);
    mkdirSync(path.join(proj, sid, 'subagents'), { recursive: true });
    const subFile = path.join(proj, sid, 'subagents', 'agent-a1.jsonl');
    writeFileSync(subFile, [sideReply(30_000), sideReply(270_000)].join('\n') + '\n');
    expect(run(METER, ['tokens', subFile]).stdout.trim()).toBe('null');
    expect(run(METER, ['tokens', subFile, '--sidechain']).stdout.trim()).toBe('270000');

    const hookAs = (extra: Record<string, unknown>) => {
      const r = run(METER, ['hook'], {
        input: JSON.stringify({ session_id: sid, transcript_path: main, hook_event_name: 'PostToolUse', ...extra }),
        env: { CLAUDE_CTX_STATE_DIR: path.join(proj, 'state') },
      });
      expect(r.status).toBe(0);
      return r.stdout ? (JSON.parse(r.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext : null;
    };
    const sub = hookAs({ agent_id: 'a1', agent_type: 'builder' });
    expect(sub).toContain('270k tokens');
    expect(hookAs({ agent_id: 'a1', agent_type: 'builder' })).toBeNull(); // once per subagent
    const parent = hookAs({}); // the subagent did not use up the parent's one-time notice
    expect(parent).toContain('262k tokens');
    expect(parent).not.toContain('subagent');
    expect(hookAs({ agent_id: 'no-file', agent_type: 'builder' })).toBeNull(); // never judged by the parent's context
  });

  it('gives every agent, ops included, warn 250k and the handoff at the 300k ceiling', () => {
    // Owner 2026-12-07 (#359): the handoff is at 300k for everyone. Ops had 150k (2026-11-09); that was more room than
    // the others then, and is less now.
    const proj = scratch('ops');
    const sid = 'sess-ops';
    const main = transcriptFile(proj, sid, [mainReply(1000)]);
    mkdirSync(path.join(proj, sid, 'subagents'), { recursive: true });
    const agentAt = (id: string, n: number, agentType: string) => {
      writeFileSync(path.join(proj, sid, 'subagents', `agent-${id}.jsonl`), sideReply(n) + '\n');
      const r = run(METER, ['hook'], {
        input: JSON.stringify({ session_id: sid, transcript_path: main, hook_event_name: 'PostToolUse', agent_id: id, agent_type: agentType }),
        env: { CLAUDE_CTX_STATE_DIR: path.join(proj, 'state') },
      });
      expect(r.status).toBe(0);
      return r.stdout ? (JSON.parse(r.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext : null;
    };
    expect(agentAt('o1', 150_000, 'ops')).toBeNull();
    expect(agentAt('o2', 250_000, 'ops')).toContain('handoff target 300k');
    expect(agentAt('o4', 299_000, 'ops')).not.toContain('HARD CEILING');
    const ceiling = agentAt('o5', 300_000, 'ops');
    expect(ceiling).toContain('ceiling 300k');
    expect(ceiling).toContain('/task-handoff');

    expect(agentAt('b1', 100_000, 'builder')).toBeNull();
    expect(agentAt('b2', 250_000, 'builder')).toContain('handoff target 300k');
    const builderCeiling = agentAt('b3', 300_000, 'builder');
    expect(builderCeiling).toContain('ceiling 300k');
    expect(builderCeiling).toContain('You are a subagent');
  });
});

// ---- guard -------------------------------------------------------------------------------------
type Decision = 'deny' | 'ask' | 'allow';
function check(mode: string, input: Record<string, unknown>): { decision: Decision; reason: string } {
  const r = run(GUARD, ['check', mode, JSON.stringify(input)]);
  expect(r.status, r.stderr).toBe(0);
  const out = JSON.parse(r.stdout) as null | { hookSpecificOutput: { permissionDecision: Decision; permissionDecisionReason: string } };
  return out ? { decision: out.hookSpecificOutput.permissionDecision, reason: out.hookSpecificOutput.permissionDecisionReason } : { decision: 'allow', reason: '' };
}
function hookStdin(mode: string, input: Record<string, unknown>): Decision {
  const r = run(GUARD, [mode], { input: JSON.stringify(input) });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout ? (JSON.parse(r.stdout) as { hookSpecificOutput: { permissionDecision: Decision } }).hookSpecificOutput.permissionDecision : 'allow';
}

describe('guard: command rules (real CLI, check mode)', () => {
  let cwd: string;
  beforeAll(() => { cwd = scratch('guard'); }); // not a git repo: no branch rule, no writer lock
  const bash = (command: string, extra: Record<string, unknown> = {}) => ({ tool_name: 'Bash', tool_input: { command }, cwd, session_id: 'rules', ...extra });

  it.each([
    'git push origin main',
    'git push origin HEAD:main',
    'gh pr merge 5',
    'bash ops/pilot-linux/deploy.sh',
    'docker volume rm x',
    'rm -rf evidence',
    'git checkout main && git merge x',
    // gaps found while building this test
    'git -C "/some dir" push origin main',
    'git -c credential.helper= -c "credential.helper=!gh auth git-credential" push -u origin main dev/m0-lean-slice',
    'rm -rf /',
    'git push --force origin dev/m0-lean-slice',
    // review 2026-11-08: quoted absolute paths (every path here has a space: "Founder A") were blanked
    'rm -rf "/c/Users/Founder A/meta-lister-platform/00_COMMAND_CENTER/evidence"',
    'rm -rf "/c/Users/Founder A/meta-lister-platform/.worktrees/2-p2"',
    'rm -rf "/c/Users/Founder A/meta-lister-platform"',
    'rm -rf "/c/Users/Founder A"',
    'bash "/c/Users/Founder A/meta-lister-platform/ops/pilot-linux/deploy.sh" abc 10.0.0.5',
    // review: other ways to merge or to change main
    'gh pr -R owner/repo merge 1 --squash',
    'gh pr --repo owner/repo merge 1',
    'gh -R owner/repo pr merge 1',
    `gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: "PR_x"}) { clientMutationId } }'`,
    `gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {pullRequestId: "PR_x"}) { clientMutationId } }'`,
    'gh api -X PATCH repos/o/r/git/refs/heads/main -f sha=abc123 -F force=true',
    'gh api -X PUT repos/o/r/contents/README.md -f branch=main -f message=x -f content=eA==',
    // review: deploy and delete forms
    'ssh me@cloudhost ./meta-lister-pilot/deploy.sh abc 10.0.0.5',
    'ssh me@cloudhost meta-lister-pilot/deploy.sh abc 10.0.0.5',
    'ssh me@cloudhost ~/meta-lister-pilot/seed.sh',
    "ssh me@cloudhost 'meta-lister-pilot/seed.sh'",
    'bash -c "ops/pilot-linux/deploy.sh abc 10.0.0.5"',
    'find 00_COMMAND_CENTER/evidence -delete',
    'rm -rf ~/meta-lister-platform',
    "bash <<'EOF'\nrm -rf evidence\nEOF",
    // review: VMs and databases
    'virsh -c qemu:///system destroy dreidas-worker',
    'sudo virsh --connect qemu:///system undefine dreidas-worker --remove-all-storage',
    'psql "$DATABASE_URL" -c "TRUNCATE jobs, listings CASCADE"',
    'psql "$DATABASE_URL" -c "DROP TABLE listings CASCADE"',
    'psql "$DATABASE_URL" -c "DELETE FROM listings"',
    // review: the writer lock file is changed only by the guard
    'rm .git/worktrees/2-p2/claude-writer.json',
    'echo {} > "/c/repo/.git/worktrees/2-p2/claude-writer.json"',
  ])('project denies %s', (command) => {
    expect(check('project', bash(command)).decision).toBe('deny');
  });

  // Re-review of 3e7a656. The pre-push hook is the real check for refs; these are the guard's own rules on the whole
  // raw command, so a wrapper (bash -c, powershell -Command, cmd /c, eval) does not hide them.
  it.each([
    // a push wrapped in a quoted shell call, or with a redirect right after the ref (the lookahead missed `main"`)
    'bash -c "git push origin main"',
    "bash -c 'git push origin HEAD:main'",
    'sh -c "git push -u origin HEAD:main"',
    'powershell -NoProfile -Command "git push origin HEAD:main"',
    'cmd //c "git push origin HEAD:main"',
    'eval "git push origin HEAD:main"',
    'git push origin HEAD:main>/dev/null',
    // skipping or redirecting the git hook
    'git push --no-verify origin task/3-x',
    'git push --no-veri origin HEAD:main',
    'bash -c "git push --no-verify origin task/3-x"',
    'git -c core.hooksPath=/dev/null push origin task/3-x',
    'git config core.hooksPath .nohooks',
    `GIT_CONFIG_PARAMETERS="'core.hooksPath'='x'" git push origin task/3-x`,
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hookspath GIT_CONFIG_VALUE_0=/x git push',
    'git config --global include.path ~/no-hooks.cfg',
    'git --git-dir=/tmp/copy.git push origin HEAD:main',
    'GIT_DIR=/tmp/copy.git git push origin HEAD:main',
    'git --git-dir /tmp/copy.git push origin task/3-x',
    'git send-pack ../remote.git HEAD:refs/heads/main',
    // the whose-branch check (#352): only task.mjs's own pushes set this
    'DEVFLOW_OWNER_CHECKED=1 git push origin task/7-x',
    'env DEVFLOW_OWNER_CHECKED=1 git push origin task/7-x',
    'export DEVFLOW_OWNER_CHECKED=1; git push origin task/7-x',
    'bash -c "DEVFLOW_OWNER_CHECKED=1 git push origin task/7-x"',
    `node -e "process.env.DEVFLOW_OWNER_CHECKED='1'; require('child_process').execSync('git push')"`,
    `node -e "require('child_process').spawnSync('git', ['push'], { env: { DEVFLOW_OWNER_CHECKED: '1' } })"`,
    'cp .claude/git-hooks/pre-push .git/hooks/pre-push',
    'echo "exit 0" > .git/hooks/pre-push',
    'rm -f .git/hooks/pre-push',
    `node -e "require('fs').unlinkSync('.git/hooks/pre-push')"`,
    'sed -i "s/exit 1/exit 0/" "$(git rev-parse --git-common-dir)/hooks/pre-push"',
    'echo "[core]" >> .git/config',
    // merging or moving branches through GitHub, in any wrapper
    'curl -X PUT -H "Authorization: Bearer $(gh auth token)" https://api.github.com/repos/o/r/pulls/17/merge',
    `gh alias set mm 'pr merge'`,
    'gh alias import aliases.yml',
    'bash -c "gh pr merge 17 --squash"',
    'powershell -Command "gh pr merge 17"',
    'cmd /c gh pr merge 17',
    'eval "gh pr merge 17"',
    'gh api -X POST repos/o/r/merges -f base=dev/m0-lean-slice -f head=task/1-x',
    'gh api -X PATCH repos/o/r/git/refs/heads/dev/m0-lean-slice -f sha=abc123 -F force=true',
    'gh api -X DELETE repos/o/r/git/refs/heads/dev/m0-lean-slice',
    'gh api --method DELETE repos/o/r/git/refs/heads/dev/m0-lean-slice',
    'curl -X DELETE -H "Authorization: Bearer $(gh auth token)" https://api.github.com/repos/o/r/git/refs/heads/dev/m0-lean-slice',
    'bash -c "gh api -XPATCH repos/o/r/git/refs/heads/main -f sha=abc123"',
    'gh api -X POST repos/o/r/branches/main/rename -f new_name=old-main',
    // deleting dev/m0-lean-slice (the pre-push hook refuses it too)
    'git push origin --delete dev/m0-lean-slice',
    'git push origin :dev/m0-lean-slice',
    // deploy, seed and release spellings
    "ssh me@cloudhost 'cd ~/meta-lister-pilot && timeout 900 ./deploy.sh abc 10.0.0.5'",
    "ssh me@cloudhost 'cd ~/meta-lister-pilot && PILOT_ADMIN_EMAIL=ops@x.com ./deploy.sh abc 10.0.0.5'",
    "ssh me@cloudhost 'cd ~/meta-lister-pilot && timeout 300 ./seed.sh'",
    'cat ops/pilot-linux/deploy.sh | ssh me@cloudhost bash -s abc 10.0.0.5',
    'bash < ops/pilot-linux/deploy.sh',
    'timeout 900 ./ops/pilot-linux/deploy.sh abc 10.0.0.5',
    'nice -n 5 ./ops/pilot-linux/deploy.sh abc 10.0.0.5',
    'PILOT_ADMIN_EMAIL=ops@x.com ./ops/pilot-linux/deploy.sh abc 10.0.0.5',
    "ssh me@cloudhost 'docker run --rm pilot node --import tsx scripts/pilot-seed.ts'",
    'npm run-script release',
    'npx tsx ops/release/cli.ts',
    'node --import tsx ops/release/cli.ts',
    // a listing of protected folders piped into a delete
    'ls backups | xargs rm -rf',
  ])('project denies (re-review) %s', (command) => {
    expect(check('project', bash(command)).decision).toBe('deny');
  });

  it.each([
    'Get-ChildItem .worktrees -Directory | Remove-Item -Recurse -Force',
    'Get-ChildItem "C:\\Users\\Founder A\\meta-lister-platform\\.worktrees" | Remove-Item -Recurse -Force',
    'gci .\\00_COMMAND_CENTER\\evidence | ri -r -fo',
    'Get-ChildItem backups | Remove-Item -Recurse -Force',
    'gci .worktrees | % { Remove-Item $_.FullName -Recurse -Force }',
    'powershell -NoProfile -Command "Get-ChildItem .worktrees | Remove-Item -Recurse -Force"',
    'Invoke-RestMethod -Method Put -Uri https://api.github.com/repos/o/r/pulls/17/merge -Headers $h',
    'cmd /c "git push origin HEAD:main"',
    'Set-Content -Path .git\\hooks\\pre-push -Value "exit 0"',
    'Remove-Item .git\\hooks\\pre-push',
    '$env:DEVFLOW_OWNER_CHECKED = "1"; git push origin task/7-x',
    '[Environment]::SetEnvironmentVariable("DEVFLOW_OWNER_CHECKED", "1")',
  ])('project denies PowerShell (re-review) %s', (command) => {
    expect(check('project', { tool_name: 'PowerShell', tool_input: { command }, cwd, session_id: 'rules' }).decision).toBe('deny');
  });

  it.each([
    ['Edit', path.join('.git', 'hooks', 'pre-push')],
    ['Write', path.join('.git', 'config')],
    ['Write', path.join('.git', 'worktrees', '2-p2', 'config.worktree')],
  ])('project denies the %s tool on %s', (tool, file) => {
    expect(check('project', { tool_name: tool, tool_input: { file_path: path.join(cwd, file) }, cwd, session_id: 'rules' }).decision).toBe('deny');
  });

  it.each([
    // the usability lens: ordinary commands that were refused
    'git add ops/pilot-linux/deploy.sh ops/pilot-linux/seed.sh && git commit -m "fix deploy and seed"',
    'git add ops/pilot-linux/common.sh ops/pilot-linux/deploy.sh',
    'git diff -- ops/pilot-linux/install.sh ops/pilot-linux/seed.sh',
    'shellcheck ops/pilot-linux/install.sh ops/pilot-linux/deploy.sh',
    'git grep -n truncate src',
    'grep -rn TRUNCATE src',
    "grep -rn 'truncate' src",
    'git merge-base HEAD origin/dev/m0-lean-slice',
    'git ls-files | xargs grep -l "=>"',
    // searching for the words the whole-command rules look for, and reading the hook
    'grep -rn hooksPath .claude',
    'grep -rn "gh pr merge" .claude docs',
    'grep -rn "push --no-verify" docs',
    'grep -rn DEVFLOW_OWNER_CHECKED scripts .claude',
    'git commit -m "task.mjs pushes set DEVFLOW_OWNER_CHECKED"',
    'rg -n "pulls/17/merge|mergePullRequest" .claude',
    'git rev-parse --git-common-dir',
    'ls .git/hooks',
    'cat .git/hooks/pre-push',
    'node .claude/hooks/install-git-hooks.mjs',
    'node .claude/hooks/install-git-hooks.mjs --check',
    'gh api repos/o/r/git/refs/heads/main',
    'git log --merges --oneline -5',
    'git push -u origin task/3-x',
    'git push origin task/3-x 2>&1 | tail -3',
    'git rev-parse --git-dir && git push -u origin task/3-x',
  ])('project allows (re-review) %s', (command) => {
    expect(check('project', bash(command)).decision).toBe('allow');
  });

  it('project asks before the installer replaces a different pre-push hook', () => {
    expect(check('project', bash('node .claude/hooks/install-git-hooks.mjs --force')).decision).toBe('ask');
  });

  it.each([
    'Remove-Item -Recurse -Force "00_COMMAND_CENTER\\evidence"',
    "Remove-Item -Recurse -Force '.worktrees\\2-p2'",
    'powershell -NoProfile -ExecutionPolicy Bypass -File "C:\\Users\\Founder A\\meta-lister-platform\\scripts\\pilot-backup.ps1" -RestoreFrom $latest.FullName',
    '& "C:\\Users\\Founder A\\meta-lister-platform\\scripts\\pilot-backup.ps1" -RestoreFrom $b',
    'gh.exe pr merge 1',
    'git.exe push origin main',
    '& "C:\\Program Files\\Git\\cmd\\git.exe" push origin main',
    'rmdir -Recurse -Force .\\00_COMMAND_CENTER\\evidence',
    'rd -r backups',
    'ri -r -fo .worktrees\\2-p2',
    'del -Recurse 00_COMMAND_CENTER\\evidence',
    'cmd /c rmdir /s /q 00_COMMAND_CENTER\\evidence',
    'Remove-Item "C:\\repo\\.git\\worktrees\\2-p2\\claude-writer.json"',
  ])('project denies PowerShell %s', (command) => {
    expect(check('project', { tool_name: 'PowerShell', tool_input: { command }, cwd, session_id: 'rules' }).decision).toBe('deny');
  });

  // #391: a protected folder written with a shell escape is the same folder to the shell. Bash drops an unquoted
  // backslash and a backslash-newline; PowerShell drops a backtick before a character, and a backtick-newline continues
  // the line. Every one of these was allowed before.
  it.each([
    ['Bash', 'rm -rf .worktree\\s'],
    ['Bash', 'rm -rf 00_COMMAND\\_CENTER'],
    ['Bash', 'rm -rf evi\\dence'],
    ['Bash', 'rm -r -f back\\ups'],
    ['Bash', 'rm -rf .work\\\ntrees'],
    ['Bash', 'rm -rf \\\n  evidence'],
    ['Bash', 'rm -rf .work\\\r\ntrees'],
    ['Bash', 'bash -c "rm -rf .worktree\\s"'],
    ['PowerShell', 'Remove-Item .worktree`s -Recurse'],
    ['PowerShell', 'Remove-Item `\n evidence -Recurse -Force'],
    ['PowerShell', 'Remove-Item -Recurse -Force 00_COMMAND`_CENTER'],
    ['PowerShell', 'gci .work`trees | Remove-Item -Recurse'],
  ])('project denies a protected folder written with an escape (#391): %s %j', (tool_name, command) => {
    const r = check('project', { tool_name, tool_input: { command }, cwd, session_id: 'rules' });
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(/Recursive delete/);
  });

  it.each([
    ['Bash', 'rm -rf build\\out'],
    ['Bash', 'rm -rf dist \\\n  coverage'],
    ['Bash', 'rm -rf "$TMPDIR/x"'],
    ['PowerShell', 'Remove-Item -Recurse -Force C:\\Users\\founder-b\\AppData\\Local\\Temp\\x'],
    ['PowerShell', 'Remove-Item -Recurse -Force .\\dist'],
    ['PowerShell', 'Remove-Item -Recurse -Force `\n  .\\dist'],
    ['PowerShell', 'Remove-Item -Recurse -Force "D:\\My Projects\\meta-lister-platform\\dist"'],
  ])('project still allows an ordinary delete written with escapes (#391): %s %j', (tool_name, command) => {
    expect(check('project', { tool_name, tool_input: { command }, cwd, session_id: 'rules' }).decision).toBe('allow');
  });

  // #394: a protected folder the command first puts in a variable is the same delete. Every one was allowed before.
  it.each([
    ['Bash', 'D=.worktrees; rm -rf $D'],
    ['Bash', 'D=.worktrees/2-p2 && rm -rf "$D"'],
    ['Bash', 'export EV="00_COMMAND_CENTER/evidence"; rm -rf "${EV}"'],
    ['Bash', 'for d in .worktrees/*; do rm -rf "$d"; done'],
    ['Bash', 'B=backups\nrm -r -f $B'],
    ['Bash', 'W=.worktree\\s; rm -rf $W'],
    ['PowerShell', '$d = ".worktrees"; Remove-Item $d -Recurse -Force'],
    ['PowerShell', "$E='evidence'; Remove-Item -Recurse -Force $E"],
    ['PowerShell', 'foreach ($w in Get-ChildItem .worktrees) { Remove-Item $w -Recurse }'],
  ])('project denies a protected folder held in a variable (#394): %s %j', (tool_name, command) => {
    const r = check('project', { tool_name, tool_input: { command }, cwd, session_id: 'rules' });
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(/Recursive delete/);
  });

  it.each([
    ['Bash', 'rm -rf "$TMPDIR/backup-test"'],
    ['Bash', 'OUT=dist; rm -rf "$OUT"'],
    ['Bash', 'for f in build coverage; do rm -rf "$f"; done'],
    ['Bash', 'B=backups; ls "$B"; rm -rf dist'],
    ['Bash', 'git -c user.name=evidence commit -m x && rm -rf build'],
    ['PowerShell', '$t = Join-Path $env:TEMP "x"; Remove-Item $t -Recurse -Force'],
    ['PowerShell', 'Get-ChildItem dist | % { Remove-Item $_ -Recurse }'],
  ])('project still allows an ordinary delete through a variable (#394): %s %j', (tool_name, command) => {
    expect(check('project', { tool_name, tool_input: { command }, cwd, session_id: 'rules' }).decision).toBe('allow');
  });

  // #398: a protected folder reached through an earlier cd / Set-Location / pushd in the same command, or through a ..
  // path out of the folder the command starts in, is the same delete. The target is judged by its path from the start
  // folder, never by the absolute path, so a session that works inside .worktrees/<task>/ may still delete its own dist.
  const worktree = () => { const wt = path.join(cwd, '.worktrees', 'task'); mkdirSync(path.join(wt, 'src'), { recursive: true }); return wt; };
  it.each([
    ['Bash', 'cd .worktrees && rm -rf 2-p2'],
    ['Bash', 'cd 00_COMMAND_CENTER && rm -rf x'],
    ['Bash', 'cd 00_COMMAND_CENTER; rm -rf evidence/x'],
    ['Bash', 'pushd .worktrees && rm -rf 2-p2'],
    ['Bash', 'cd .worktrees/2-p2 && rm -rf .'],
    ['Bash', 'cd .worktrees && rm -rf 2-*'],
    ['Bash', 'cd backups\nrm -r -f old'],
    ['Bash', 'cd .git && rm -rf refs'],
    ['Bash', 'cd .worktrees && find 2-p2 -delete'],
    ['Bash', 'bash -c "cd .worktrees && rm -rf 2-p2"'],
    ['Bash', 'D=2-p2; cd .worktrees && rm -rf "$D"'],
    ['PowerShell', 'Set-Location .worktrees; Remove-Item 2-p2 -Recurse'],
    ['PowerShell', 'cd .worktrees; Remove-Item -Recurse -Force -LiteralPath 2-p2'],
    ['PowerShell', 'sl 00_COMMAND_CENTER; ri x -r'],
    ['PowerShell', 'Push-Location .worktrees; Remove-Item -Path 2-p2 -Recurse -Force'],
  ])('project denies a protected folder reached through cd (#398): %s %j', (tool_name, command) => {
    const r = check('project', { tool_name, tool_input: { command }, cwd, session_id: 'rules' });
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(/Recursive delete/);
  });

  it('project denies deleting the start folder by its own name after cd .. (#398)', () => {
    for (const [tool_name, command] of [['Bash', `cd .. && rm -rf ${path.basename(cwd)}`], ['PowerShell', `cd ..; Remove-Item ${path.basename(cwd)} -Recurse -Force`]]) {
      const r = check('project', { tool_name, tool_input: { command }, cwd, session_id: 'rules' });
      expect(r.decision, command).toBe('deny');
      expect(r.reason).toMatch(/Recursive delete/);
    }
  });

  it.each([
    ['Bash', 'cd .. && rm -rf other-task'],
    ['Bash', 'rm -rf ../other-task'],
    ['Bash', 'cd .. && rm -rf task'],
    ['Bash', 'rm -rf ../..'],
    ['PowerShell', 'Set-Location ..; Remove-Item other-task -Recurse -Force'],
  ])('project denies, inside .worktrees/<task>/, a sibling worktree or a folder above (#398): %s %j', (tool_name, command) => {
    const r = check('project', { tool_name, tool_input: { command }, cwd: worktree(), session_id: 'rules' });
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(/Recursive delete/);
  });

  it.each([
    ['Bash', 'rm -rf dist'],
    ['Bash', 'cd src && rm -rf dist'],
    ['Bash', 'rm -rf ./node_modules/.cache coverage'],
    ['Bash', 'cd src/../src && rm -rf out'],
    ['PowerShell', 'Set-Location src; Remove-Item dist -Recurse -Force'],
  ])('project still allows, inside .worktrees/<task>/, deleting its own build output (#398): %s %j', (tool_name, command) => {
    expect(check('project', { tool_name, tool_input: { command }, cwd: worktree(), session_id: 'rules' }).decision).toBe('allow');
  });

  it.each([
    ['Bash', 'cd build && rm -rf out'],
    ['Bash', 'cd "$TMPDIR" && rm -rf x'],
    ['Bash', 'cd src && rm -rf dist'],
    ['Bash', 'cd .worktrees && ls; cd .. && rm -rf dist'],
    ['Bash', 'cd .claude/worktrees/x && rm -rf dist'],
    ['PowerShell', 'Set-Location src; Remove-Item dist -Recurse -Force'],
  ])('project still allows an ordinary delete after cd (#398): %s %j', (tool_name, command) => {
    expect(check('project', { tool_name, tool_input: { command }, cwd, session_id: 'rules' }).decision).toBe('allow');
  });

  // #20: a file written or deleted through the GitHub contents API is a commit made without git, the pre-push hook or a
  // pull request, on the default branch (main) when no branch is named. Every write is refused, on any branch, in every
  // spelling gh accepts for the method and the fields. Each one was allowed before.
  const PUT_BODY = '-f message=m -f content=eA==';
  it.each([
    ['Bash', `gh api -X PUT repos/o/r/contents/README.md ${PUT_BODY}`],
    ['Bash', `gh api -XPUT repos/o/r/contents/README.md ${PUT_BODY}`],
    ['Bash', `gh api -X=PUT repos/o/r/contents/README.md ${PUT_BODY}`],
    ['Bash', 'gh api -iXPUT repos/o/r/contents/README.md -if message=m -if content=eA=='],
    ['Bash', `gh api -iX PUT repos/o/r/contents/README.md ${PUT_BODY}`],
    ['Bash', 'gh api --method PUT repos/o/r/contents/README.md --raw-field message=m --raw-field content=eA=='],
    ['Bash', 'gh api --method=PUT repos/o/r/contents/README.md --field=message=m --field=content=eA=='],
    ['Bash', 'gh api repos/o/r/contents/README.md -X put -fmessage=m -fcontent=eA=='],
    ['Bash', 'gh api repos/o/r/contents/README.md -f message=m -f content=eA=='],
    ['Bash', 'gh api repos/o/r/contents/README.md -ifmessage=m -ifcontent=eA=='],
    ['Bash', 'gh api repos/o/r/contents/README.md -F message=m -F content=@body.b64'],
    ['Bash', 'gh api -X PUT repos/o/r/contents/src/x.ts --input body.json'],
    ['Bash', 'gh api repos/o/r/contents/src/x.ts --input=body.json'],
    ['Bash', 'gh api -X DELETE repos/o/r/contents/README.md -f message=m -f sha=abc123'],
    ['Bash', 'gh api -iXDELETE repos/o/r/contents/README.md -f message=m -f sha=abc123'],
    ['Bash', 'gh api -X PATCH repos/o/r/contents/README.md -f message=m'],
    ['Bash', `gh api -X PUT /repos/o/r/contents/README.md ${PUT_BODY}`],
    ['Bash', `gh api -X PUT 'repos/{owner}/{repo}/contents/README.md' ${PUT_BODY}`],
    ['Bash', `gh api -X PUT https://api.github.com/repos/o/r/contents/README.md ${PUT_BODY}`],
    ['Bash', `gh api -X PUT "repos/o/r/contents/docs/my notes.md" ${PUT_BODY}`],
    ['Bash', `gh api -X PUT repos/o/r/contents/README.md -f branch=task/1-x ${PUT_BODY}`],
    ['Bash', `gh api "-X" "PUT" "repos/o/r/contents/README.md" ${PUT_BODY}`],
    ['Bash', 'gh.exe api -X PUT repos/o/r/contents/README.md --input -'],
    ['Bash', `bash -c "gh api -XPUT repos/o/r/contents/README.md ${PUT_BODY}"`],
    ['Bash', `bash -c "gh api -f message='a;b' -X PUT repos/o/r/contents/README.md -f content=eA=="`],
    ['Bash', `eval "gh api -X PUT repos/o/r/contents/README.md ${PUT_BODY}"`],
    ['Bash', `gh api -X PUT repos/o/r/con\\tents/README.md ${PUT_BODY}`],
    ['Bash', `P=repos/o/r/contents/README.md; gh api -X PUT $P ${PUT_BODY}`],
    ['Bash', `M=PUT; gh api -X $M repos/o/r/contents/README.md ${PUT_BODY}`],
    ['PowerShell', `gh api -X PUT repos/o/r/contents/README.md ${PUT_BODY}`],
    ['PowerShell', `& gh.exe api --method=DELETE repos/o/r/contents/README.md -f message=m -f sha=abc123`],
    ['PowerShell', `gh api -iXPUT repos/o/r/con\`tents/README.md ${PUT_BODY}`],
  ])('project denies a file write through the GitHub contents API (#20): %s %j', (tool_name, command) => {
    const r = check('project', { tool_name, tool_input: { command }, cwd, session_id: 'rules' });
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(/contents API/);
  });

  it.each([
    ['Bash', 'gh api repos/o/r/contents/README.md'],
    ['Bash', 'gh api repos/o/r/contents/README.md --jq .content'],
    ['Bash', "gh api repos/o/r/contents/docs -q '.[].name'"],
    ['Bash', 'gh api "repos/o/r/contents/README.md?ref=task/1-x"'],
    ['Bash', 'gh api -H "Accept: application/vnd.github.raw" repos/o/r/contents/README.md'],
    ['Bash', 'gh api -i repos/o/r/contents/README.md'],
    ['Bash', 'gh api -X GET repos/o/r/contents/README.md -f ref=task/1-x'],
    ['Bash', 'gh api -XGET repos/o/r/contents/README.md -F ref=v1.0'],
    ['Bash', 'gh api --method=GET repos/o/r/contents/README.md --raw-field ref=task/1-x'],
    ['Bash', 'gh api -X POST repos/o/r/issues/1/comments -f body=x'],
    ['Bash', 'gh api -X PATCH repos/o/r/issues/comments/5 --input -'],
    ['Bash', 'git commit -m "guard: refuse gh api -X PUT repos/o/r/contents/x"'],
    ['Bash', 'grep -rn "gh api -X PUT repos/o/r/contents" docs'],
    ['PowerShell', 'gh api repos/o/r/contents/README.md --jq .sha'],
  ])('project still allows reading through the GitHub contents API, and other API writes (#20): %s %j', (tool_name, command) => {
    expect(check('project', { tool_name, tool_input: { command }, cwd, session_id: 'rules' }).decision).toBe('allow');
  });

  // #52: curl, wget and PowerShell's Invoke-RestMethod / Invoke-WebRequest reach the same contents API and repository
  // settings as gh api (the ruleset lets founders' admin tokens bypass it). Each one was allowed before.
  const CT = 'https://api.github.com/repos/o/r/contents/README.md';
  it.each([
    ['Bash', `curl -X PUT -H "Authorization: Bearer $T" ${CT} -d @body.json`],
    ['Bash', `curl -sS -XDELETE ${CT} --data '{"sha":"x","message":"m"}'`],
    ['Bash', `curl --request PUT ${CT} --data-binary @b.json`],
    ['Bash', `curl -d @b.json ${CT}`],
    ['Bash', `curl -sd @b.json ${CT}`],
    ['Bash', `curl --json @b.json -X PUT ${CT}`],
    ['Bash', `curl -T b.json ${CT}`],
    ['Bash', `curl.exe -X PUT ${CT} -d @b.json`],
    ['Bash', `/usr/bin/curl -X PUT ${CT} -d @b.json`],
    ['Bash', `bash -c "curl -X PUT ${CT} -d @b.json"`],
    ['Bash', `U=${CT}; curl -X PUT $U -d @b.json`],
    ['Bash', `curl -X PUT https://api.github.com/repos/o/r/con\\tents/README.md -d @b.json`],
    ['Bash', `wget --method=PUT --body-file=b.json ${CT}`],
    ['Bash', `wget --post-file=b.json ${CT}`],
    ['PowerShell', `Invoke-RestMethod -Method Put -Uri ${CT} -Body $b`],
    ['PowerShell', `irm ${CT} -Method DELETE -Body $b`],
    ['PowerShell', `iwr -Method:Put -Uri ${CT} -InFile b.json`],
    ['PowerShell', `invoke-webrequest -Uri ${CT} -Meth Put -Body $b`],
    ['PowerShell', `Invoke-RestMethod -CustomMethod PUT -Uri ${CT} -Body $b`],
    ['PowerShell', `$u = '${CT}'; Invoke-RestMethod -Method Put -Uri $u -Body $b`],
  ])('project denies a file write through the contents API with curl, wget or Invoke-RestMethod (#52): %s %j', (tool_name, command) => {
    const r = check('project', { tool_name, tool_input: { command }, cwd, session_id: 'rules' });
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(/contents API/);
  });

  it.each([
    ['Bash', 'curl -X PUT https://api.github.com/repos/o/r/branches/main/protection -d @p.json'],
    ['Bash', 'curl -sS -X DELETE https://api.github.com/repos/o/r/rulesets/1'],
    ['Bash', `curl -X PATCH https://api.github.com/repos/o/r -d '{"allow_auto_merge":true}'`],
    ['Bash', 'curl --request POST https://api.github.com/orgs/o/rulesets --data @r.json'],
    ['PowerShell', 'Invoke-RestMethod -Method Patch -Uri https://api.github.com/repos/o/r -Body $b'],
    ['PowerShell', 'irm -Method Delete https://api.github.com/repos/o/r/branches/main/protection'],
  ])('project denies a settings change with curl or Invoke-RestMethod (#52): %s %j', (tool_name, command) => {
    const r = check('project', { tool_name, tool_input: { command }, cwd, session_id: 'rules' });
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(/rulesets, branch protection or repository settings/);
  });

  it.each([
    ['Bash', `curl -fsSL ${CT}`],
    ['Bash', `curl -H "Accept: application/vnd.github.raw" ${CT}`],
    ['Bash', `curl -X GET ${CT}`],
    ['Bash', `curl -G -d ref=task/1-x ${CT}`],
    ['Bash', `curl -sG --data-urlencode ref=task/1-x ${CT}`],
    ['Bash', `curl -s -D - ${CT}`],
    ['Bash', `curl -I ${CT}`],
    ['Bash', 'curl -X POST https://api.github.com/repos/o/r/issues/1/comments -d @c.json'],
    ['Bash', 'curl -X POST http://localhost:3000/hooks/ghl -d @x.json'],
    ['Bash', 'curl -s https://api.github.com/repos/o/r/rulesets'],
    ['Bash', 'curl -s https://api.github.com/repos/o/r/branches/main/protection'],
    ['Bash', `wget -qO- ${CT}`],
    ['Bash', 'git commit -m "guard: refuse curl -X PUT https://api.github.com/repos/o/r/contents/x"'],
    ['PowerShell', `Invoke-RestMethod -Uri ${CT} -Headers $h`],
    ['PowerShell', `irm -Method Get ${CT}`],
    ['PowerShell', `Invoke-WebRequest -Uri ${CT} -Body @{ ref = 'task/1-x' }`],
    ['PowerShell', 'Invoke-RestMethod -Method Post -Uri https://api.github.com/repos/o/r/issues/1/comments -Body $b'],
  ])('project still allows reads and other API calls with curl, wget or Invoke-RestMethod (#52): %s %j', (tool_name, command) => {
    expect(check('project', { tool_name, tool_input: { command }, cwd, session_id: 'rules' }).decision).toBe('allow');
  });

  // #52: the read-only "GitHub API write" rule and the project "Changing main" rule read gh api's method and fields in
  // every spelling the contents rule knows (#20), and take fields with -X GET as the query of a read.
  it.each([
    'gh api -iXPUT repos/o/r/issues/1', 'gh api -X=PATCH repos/o/r/issues/1', 'gh api -iX DELETE repos/o/r/issues/comments/5',
    'gh api repos/o/r/issues -ftitle=x', 'gh api repos/o/r/issues -iftitle=x', 'gh api repos/o/r/issues -if title=x',
    'gh api repos/o/r/issues/1/comments --field=body=x', 'gh api repos/o/r/issues -X GET -f title=x -X POST',
    'curl --request DELETE https://api.github.com/repos/o/r/issues/comments/5', 'curl -sXPATCH https://api.github.com/repos/o/r/issues/1',
  ])('readonly denies a GitHub API write in another spelling (#52): %s', (command) => {
    expect(check('readonly', bash(command)).decision).toBe('deny');
  });

  it.each([
    'gh api -X GET search/issues -f q=repo:o/r', 'gh api --method GET search/issues -F q=x', 'gh api -XGET repos/o/r/commits -f sha=main',
    'gh api search/issues -X GET -f q=x', 'gh api --method=GET repos/o/r/actions/runs -f branch=main -f per_page=5',
  ])('readonly allows a gh api read with fields as its query (#52): %s', (command) => {
    expect(check('readonly', bash(command)).decision).toBe('allow');
  });

  it.each([
    'gh api -X GET -F ref=main repos/o/r/commits', 'gh api -XGET repos/o/r/commits -f sha=main',
    'gh api --method=GET repos/o/r/actions/runs -f branch=main', 'gh api repos/o/r/actions/runs -X GET -f branch=main',
  ])('project allows a gh api read whose query names main (#52): %s', (command) => {
    expect(check('project', bash(command)).decision).toBe('allow');
  });

  it.each([
    'gh api -iXDELETE repos/o/r/branches/main', 'gh api -X=PATCH repos/o/r/branches/main', 'gh api repos/o/r/branches/main -fk=v',
    'gh api repos/o/r/branches/main -ifname=x', 'gh api -X GET -f sha=main -X POST repos/o/r/statuses/x',
  ])('project denies a gh api write that names main, in every spelling (#52): %s', (command) => {
    const r = check('project', bash(command));
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(/Changing main/);
  });

  it('project asks before git reset --hard', () => {
    expect(check('project', bash('git reset --hard')).decision).toBe('ask');
  });

  it.each([
    'git push -u origin task/3-x',
    'npm run test:unit',
    'git status',
    'cat ops/pilot-linux/deploy.sh',
    'git commit -m "guard: block gh pr merge and git push origin main"',
    // review: false positives that blocked ordinary work
    'git checkout main -- package-lock.json && git commit -m "restore lockfile"',
    'git switch main && git pull && git switch task/5-x && git rebase main',
    'bash -n ops/pilot-linux/deploy.sh',
    'rm -rf "$TMPDIR/backup-test"',
    'truncate -s 0 out.log',
    'git commit -m "notes: ssh deploy.sh, rm -rf evidence and gh pr merge are now blocked"',
    'gh api repos/o/r/branches/main',
    'gh pr view 3 --json mergeable,mergeStateStatus',
    'cat "/c/repo/.git/worktrees/2-p2/claude-writer.json"',
    "cat > notes.txt <<'EOF'\nssh host deploy.sh\nEOF",
  ])('project allows %s', (command) => {
    expect(check('project', bash(command)).decision).toBe('allow');
  });

  it.each([
    'echo x > f', 'git commit -m x', 'npm install', 'sed -i s/a/b/ f',
    // review: read-only gaps
    'gh pr checkout 12', 'gh pr -R o/r checkout 12', 'npx prettier --write src', 'npx eslint --fix src', 'npx vitest run -u',
    `npx tsx -e "require('fs').writeFileSync('x.txt','y')"`, 'node .claude/hooks/handoff-draft.mjs --out notes.md',
    'node .claude/hooks/guard.mjs release-lock', 'git branch review-copy', 'git config user.name x',
    'gh api repos/o/r/issues/1/comments --input body.json', 'git tag v1', 'git stash',
  ])('readonly denies %s', (command) => {
    expect(check('readonly', bash(command)).decision).toBe('deny');
  });

  it('project mode applies the new read-only rules to a reviewer subagent', () => {
    expect(check('project', bash('gh pr checkout 12', { agent_type: 'reviewer' })).decision).toBe('deny');
  });

  it.each([
    ['project', 'mcp__plugin_gitkraken_gitkraken__git_push', 'deny'],
    ['project', 'mcp__plugin_gitkraken_gitkraken__git_commit', 'deny'],
    ['project', 'mcp__plugin_gitkraken_gitkraken__git_checkout', 'deny'],
    ['project', 'mcp__plugin_gitkraken_gitkraken__git_status', 'allow'],
    ['readonly', 'mcp__plugin_gitkraken_gitkraken__git_log_or_diff', 'allow'],
    ['readonly', 'mcp__plugin_gitkraken_gitkraken__pull_request_get_detail', 'allow'],
    ['readonly', 'mcp__plugin_gitkraken_gitkraken__issues_add_comment', 'deny'],
  ])('MCP tools: %s %s -> %s', (mode, tool, expected) => {
    expect(check(mode, { tool_name: tool, tool_input: { directory: cwd, branch: 'main' }, cwd, session_id: 'rules' }).decision).toBe(expected);
  });

  it('readonly denies the Edit tool', () => {
    const r = check('readonly', { tool_name: 'Edit', tool_input: { file_path: path.join(cwd, 'x.ts') }, cwd });
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('Edit');
  });

  it.each([
    'git diff origin/dev/m0-lean-slice...HEAD',
    'npx vitest run test/x.test.ts',
    'npm run typecheck 2>&1',
    'grep -rn foo src',
    "grep -rn '=>' src",
    // review: read-only listings that were refused
    'git stash list', 'git tag --list', 'git tag', 'npm run typecheck > NUL 2>&1',
    'git branch --show-current', 'git branch -a', 'git config --get user.name', 'git worktree list',
  ])('readonly allows %s', (command) => {
    expect(check('readonly', bash(command)).decision).toBe('allow');
  });

  it.each([
    // re-review, usability lens: reviewer false positives
    'git -C "/some dir/wt" merge-base HEAD origin/dev/m0-lean-slice',
    'grep -rn ssh ops/',
    'cat docs/ssh-setup.md',
    'git ls-files | xargs grep -l "=>"',
    'grep -rn TRUNCATE migrations',
    'grep -rn wget scripts',
  ])('readonly allows (re-review) %s', (command) => {
    expect(check('readonly', bash(command)).decision).toBe('allow');
  });

  it.each([
    // re-review, safety lens: reviewer and qa writes that got through
    'git --work-tree . commit -am x',
    'git --work-tree . push origin task/9-x',
    `gh alias set c 'pr comment'`,
    'git notes add -m x HEAD',
    'git reflog expire --expire=now --all',
    'ssh me@cloudhost uptime',
    'timeout 5 ssh me@cloudhost uptime',
    'wget https://example.invalid/x',
    'npm run test:unit -- -u',
  ])('readonly denies (re-review) %s', (command) => {
    expect(check('readonly', bash(command)).decision).toBe('deny');
  });

  it('readonly denies a PowerShell network write', () => {
    const command = 'Invoke-RestMethod -Method Post -Uri https://api.github.com/repos/o/r/issues/17/comments -Body $b';
    expect(check('readonly', { tool_name: 'PowerShell', tool_input: { command }, cwd, session_id: 'rules' }).decision).toBe('deny');
  });

  it('project mode applies the read-only rules to the reviewer and qa agents (stdin, as Claude Code runs it)', () => {
    const edit = (agentType?: string) => ({ tool_name: 'Edit', tool_input: { file_path: path.join(cwd, 'x.ts') }, cwd, session_id: 'sub', ...(agentType ? { agent_id: 'a1', agent_type: agentType } : {}) });
    expect(hookStdin('project', edit('reviewer'))).toBe('deny');
    expect(hookStdin('project', edit('qa'))).toBe('deny');
    expect(hookStdin('project', edit('builder'))).toBe('allow');
    expect(hookStdin('project', edit())).toBe('allow');
    expect(hookStdin('project', bash('git commit -m x', { agent_type: 'reviewer' }))).toBe('deny');
    expect(hookStdin('project', bash('npm run typecheck 2>&1', { agent_type: 'qa' }))).toBe('allow');
  });
});

// Consolidation (2026-12-04): main is the protected branch, dev/m0-lean-slice stays protected as legacy, and the
// founders' GitHub-only actions are refused with a reason that tells a founder how to run them personally.
describe('guard: founder-only actions (main, consolidation/candidate, merges, repo settings)', () => {
  let cwd: string;
  beforeAll(() => { cwd = scratch('founder'); }); // not a git repo
  const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command }, cwd, session_id: 'founder' });

  it.each([
    // pushes and force pushes to main
    'git push origin main', 'git push --force origin main', 'git push -f origin HEAD:main', 'git push origin +HEAD:main',
    // deleting main or consolidation/candidate, remotely or locally; force-pushing the candidate
    'git push origin --delete main', 'git push origin :main', 'git push origin -d consolidation/candidate',
    'git push origin --delete consolidation/candidate', 'git push origin :refs/heads/consolidation/candidate',
    'git push --force origin HEAD:consolidation/candidate', 'git branch -D main', 'git branch -d consolidation/candidate',
    // merging, with --admin too
    'gh pr merge 12 --admin --squash', 'gh pr merge --admin 12', 'bash -c "gh pr merge 12 --admin"',
    // rulesets, branch protection and repository settings
    'gh api -X PUT repos/DREIDAS/meta-lister-platform/branches/main/protection --input p.json',
    'gh api -X POST repos/o/r/rulesets --input ops/github/ruleset-main.json', 'gh api --method PUT repos/o/r/rulesets/123 --input r.json',
    'gh api -X DELETE repos/o/r/rulesets/123', 'gh api -X PATCH repos/o/r -F delete_branch_on_merge=true',
    'gh api repos/o/r -X PATCH -f default_branch=x', 'gh api -X POST orgs/o/rulesets --input r.json',
    'gh api -X DELETE repos/o/r/branches/dev/protection', 'bash -c "gh api -X PATCH repos/o/r -F allow_auto_merge=true"',
    'gh repo edit --delete-branch-on-merge', 'gh repo edit o/r --default-branch x',
    `gh api graphql -f query='mutation { createBranchProtectionRule(input:{}) { clientMutationId } }'`,
    'bash ops/github/apply-protection.sh', './ops/github/apply-protection.sh --founders-team',
    // #20 (fourth review): gh reads -iXDELETE as --include --method DELETE, and -if a=b as --include --raw-field a=b
    'gh api -iXDELETE repos/o/r/branches/main/protection', 'gh api -iX DELETE repos/o/r/branches/main/protection',
    'gh api -X=DELETE repos/o/r/rulesets/123', 'gh api repos/o/r/rulesets -ifname=x -if enforcement=disabled',
  ])('denies %s, telling a founder how to run it personally', (command) => {
    const r = check('project', bash(command));
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(/"! (?:<command>|gh pr merge|git push --no-verify)/);
  });

  it.each([
    'gh api repos/o/r/rulesets', 'gh api repos/o/r --jq .delete_branch_on_merge', 'gh api repos/o/r/branches/main/protection',
    'gh label create rehearsal --color ededed --description x --force', 'gh pr ready 12', 'gh pr create --draft --base main --title x --body y',
    'gh api -X POST repos/o/r/issues -f title=x', 'gh api repos/o/r/pulls/12/files --paginate', 'git push -u origin task/12-x',
    'git branch -d task/12-x', 'node scripts/dev/task.mjs checkpoint "first pass"', 'node scripts/dev/task.mjs start 12',
    'bash -n ops/github/apply-protection.sh', 'cat ops/github/apply-protection.sh', 'git log origin/consolidation/candidate --oneline -3',
  ])('allows %s', (command) => {
    expect(check('project', bash(command)).decision).toBe('allow');
  });

  it('asks before task.mjs start --force (claiming despite a blocking overlap)', () => {
    expect(check('project', bash('node scripts/dev/task.mjs start 12 --force')).decision).toBe('ask');
  });

  it('refuses commits on a tree that is on the legacy dev/m0-lean-slice branch, and allows its task branches', () => {
    const repo = path.join(scratch('legacy'), 'repo');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q');
    git(repo, 'checkout', '-q', '-b', 'dev/m0-lean-slice');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'first');
    const r = check('project', { tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: repo, session_id: 'legacy' });
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('is on dev/m0-lean-slice');
    git(repo, 'checkout', '-q', '-b', 'task/7-x');
    expect(check('project', { tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: repo, session_id: 'legacy' }).decision).toBe('allow');
  });

  it('the guard no longer says branch protection needs a paid plan, and points new work at task.mjs', () => {
    const text = readFileSync(GUARD, 'utf8');
    expect(text).not.toMatch(/paid plan/i);
    expect(text).toContain('GitHub Team');
    expect(text).not.toContain('origin/staging/program');
    expect(text).toContain('node scripts/dev/task.mjs start <issue#>');
  });
});

// #355 (D91): Claude builds and checks a release itself, only in a clean release worktree: .worktrees/release-<sha7>,
// detached at that commit, which is on origin/main, with no uncommitted changes to tracked files. Everywhere else
// npm run release and ops/release/cli.ts stay refused, and the cloud upgrade is refused too.
describe('guard: releases are built in a clean release worktree on a main commit (#355, D91)', () => {
  const RELEASE = 'npm run release -- --with-test-fixtures';
  const VERIFY = 'node --import tsx ops/release/cli.ts verify-release .tmp/release/meta-lister-platform-0.1.0-x.RELEASE.json';
  const bashIn = (cwd: string, command: string, extra: Record<string, unknown> = {}) =>
    ({ tool_name: 'Bash', tool_input: { command }, cwd, session_id: 'release', ...extra });
  /** A clone whose origin/main has one commit; returns the clone and that commit. */
  const setup = (tag: string) => {
    const base = scratch(tag);
    const origin = path.join(base, 'origin.git'), repo = path.join(base, 'repo');
    git(base, 'init', '-q', '--bare', origin);
    git(base, 'clone', '-q', origin, repo);
    git(repo, 'checkout', '-q', '-B', 'main');
    writeFileSync(path.join(repo, 'a.txt'), '1\n');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-q', '-m', 'first');
    git(repo, 'push', '-q', 'origin', 'main');
    return { repo, sha: git(repo, 'rev-parse', 'HEAD') };
  };
  const addTree = (repo: string, commit: string, name = `release-${commit.slice(0, 7)}`, branch?: string) => {
    const dir = path.join(repo, '.worktrees', name);
    git(repo, 'worktree', 'add', '-q', ...(branch ? ['-b', branch] : ['--detach']), dir, commit);
    return dir;
  };
  const expectRefused = (cwd: string, command = RELEASE) => {
    const r = check('project', bashIn(cwd, command));
    expect(r.decision, command).toBe('deny');
    expect(r.reason).toContain('.worktrees/release-<sha7>');
  };

  let clean: { repo: string; sha: string; rel: string };
  beforeAll(() => { const s = setup('release'); clean = { ...s, rel: addTree(s.repo, s.sha) }; });

  it.each([RELEASE, 'npm run-script release', VERIFY, 'npx tsx ops/release/cli.ts', `${RELEASE} && ${VERIFY}`])(
    'allows %s in a clean release worktree on a main commit', (command) => {
      expect(check('project', bashIn(clean.rel, command)).decision).toBe('allow');
    });

  it('allows it after a cd into the release worktree, and with untracked files there (.tmp/release, node_modules)', () => {
    expect(check('project', bashIn(clean.repo, `cd "${clean.rel}" && ${RELEASE}`)).decision).toBe('allow');
    mkdirSync(path.join(clean.rel, '.tmp', 'release'), { recursive: true });
    writeFileSync(path.join(clean.rel, '.tmp', 'release', 'x.RELEASE.json'), '{}');
    expect(check('project', bashIn(clean.rel, VERIFY)).decision).toBe('allow');
  });

  it('refuses it outside a release worktree: the repo itself, a folder with no git, and a run it cannot follow', () => {
    expectRefused(clean.repo);
    expectRefused(clean.repo, VERIFY);
    expectRefused(scratch('norelease'));
    expectRefused(clean.rel, `eval "${RELEASE}"`);
    expectRefused(clean.rel, `ssh me@box ${RELEASE}`);
    expectRefused(clean.rel, `${RELEASE}; cd "${clean.repo}" && ${RELEASE}`);
  });

  it.each([
    'npm run release -- --allow-dirty',
    'npm --prefix ../other run release',
    'npm -C ../other run release',
    'npm run release --prefix=../other',
    'node --import tsx ../other/ops/release/cli.ts',
    'node --import tsx C:/other/ops/release/cli.ts verify-release x.RELEASE.json',
    'npx tsx /home/x/other/ops/release/make-release.ts',
  ])('refuses %s in a clean release worktree: a dirty build, or one that runs another folder\'s release', (command) => {
    expectRefused(clean.rel, command);
  });

  it('refuses it for the reviewer and qa agents, even in a clean release worktree', () => {
    expect(check('project', bashIn(clean.rel, RELEASE, { agent_type: 'qa' })).decision).toBe('deny');
    expect(check('readonly', bashIn(clean.rel, RELEASE)).decision).toBe('deny');
  });

  it('refuses a release worktree with a changed tracked file', () => {
    const s = setup('reldirty');
    const rel = addTree(s.repo, s.sha);
    expect(check('project', bashIn(rel, RELEASE)).decision).toBe('allow');
    writeFileSync(path.join(rel, 'a.txt'), '2\n');
    expectRefused(rel);
  });

  it('refuses a release worktree at a commit that is not on origin/main', () => {
    const s = setup('relnotmain');
    git(s.repo, 'checkout', '-q', '-b', 'task/1-x');
    writeFileSync(path.join(s.repo, 'a.txt'), '3\n');
    git(s.repo, 'commit', '-q', '-am', 'not on main');
    expectRefused(addTree(s.repo, git(s.repo, 'rev-parse', 'HEAD')));
  });

  it('refuses a release worktree on a branch, and one whose name is not its commit', () => {
    const s = setup('relname');
    expectRefused(addTree(s.repo, s.sha, `release-${s.sha.slice(0, 7)}`, 'release-branch'));
    expectRefused(addTree(s.repo, s.sha, 'release-0000000'));
    expectRefused(addTree(s.repo, s.sha, `task-${s.sha.slice(0, 7)}`));
  });

  it.each([
    'bash ops/pilot-linux/upgrade-cloud.sh 42290d8',
    "ssh opsuser@cloudhost 'cd ~/meta-lister-pilot/src-42290d8/ops/pilot-linux && bash upgrade-cloud.sh 42290d8'",
    './upgrade-cloud.sh 42290d8',
    'sudo bash upgrade-cloud.sh 42290d8',
  ])('refuses the cloud upgrade, which stays a founder\'s to run: %s', (command) => {
    const r = check('project', bashIn(clean.rel, command));
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(/owner approves and runs it/);
  });

  it.each(['bash -n ops/pilot-linux/upgrade-cloud.sh', 'cat ops/pilot-linux/upgrade-cloud.sh', 'npx vitest run test/ops.upgrade-cloud.test.ts'])(
    'still allows reading and testing the cloud upgrade script: %s', (command) => {
      expect(check('project', bashIn(clean.rel, command)).decision).toBe('allow');
    });
});

describe('guard: one writer per worktree', () => {
  it('holds the lock for the first session, frees it by hand, and ignores a lock older than 60 minutes', () => {
    const repo = scratch('lock');
    git(repo, 'init', '-q');
    const write = (session: string) => hookStdin('project', { tool_name: 'Write', tool_input: { file_path: path.join(repo, 'a.txt'), content: 'x' }, cwd: repo, session_id: session });

    expect(write('session-A')).toBe('allow');
    const denied = check('project', { tool_name: 'Write', tool_input: { file_path: path.join(repo, 'a.txt') }, cwd: repo, session_id: 'session-B' });
    expect(denied.decision).toBe('deny');
    expect(denied.reason).toContain('Another Claude session (session-');
    expect(write('session-A')).toBe('allow');

    const released = run(GUARD, ['release-lock', repo]);
    expect(released.stdout).toContain('released');
    expect(write('session-B')).toBe('allow');

    // A held lock 59 minutes old still blocks; 61 minutes old is stale and ignored.
    const lockFile = path.join(git(repo, 'rev-parse', '--absolute-git-dir'), 'claude-writer.json');
    expect(existsSync(lockFile)).toBe(true);
    const lockAt = (minutesAgo: number) => writeFileSync(lockFile, JSON.stringify({ session_id: 'session-A', at: new Date(Date.now() - minutesAgo * 60_000).toISOString(), cwd: repo }));
    lockAt(59);
    expect(write('session-B')).toBe('deny');
    lockAt(61);
    expect(write('session-B')).toBe('allow');
    expect((JSON.parse(readFileSync(lockFile, 'utf8')) as { session_id: string }).session_id).toBe('session-B');
  });

  it('the check CLI is a dry run: it never writes a lock', () => {
    const repo = scratch('dry');
    git(repo, 'init', '-q');
    const lockFile = path.join(git(repo, 'rev-parse', '--absolute-git-dir'), 'claude-writer.json');
    expect(check('project', { tool_name: 'Bash', tool_input: { command: 'git add a.txt' }, cwd: repo, session_id: 'dry' }).decision).toBe('allow');
    expect(check('project', { tool_name: 'Write', tool_input: { file_path: path.join(repo, 'a.txt') }, cwd: repo, session_id: 'dry' }).decision).toBe('allow');
    expect(run(GUARD, ['check', 'project', JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git add a.txt' } })], { cwd: repo }).stdout.trim()).toBe('null');
    expect(existsSync(lockFile)).toBe(false);
  });
});

// Review 2026-11-08: the branch check and the writer lock looked at the session's cwd, not at the tree a
// "git -C <dir>" or "cd <dir> && git ..." command changes. Paths here contain spaces on purpose.
describe('guard: the tree each git command acts on, and the writer lock across trees (real repos)', () => {
  let mainTree: string;
  let taskTree: string;
  let lockFile: string;
  beforeAll(() => {
    const base = path.join(scratch('tree'), 'with space');
    mainTree = path.join(base, 'main tree');
    taskTree = path.join(base, 'task tree');
    mkdirSync(mainTree, { recursive: true });
    git(mainTree, 'init', '-q');
    git(mainTree, 'checkout', '-q', '-b', 'main');
    writeFileSync(path.join(mainTree, 'a.txt'), '1\n');
    git(mainTree, 'add', 'a.txt');
    git(mainTree, 'commit', '-q', '-m', 'first');
    git(mainTree, 'worktree', 'add', '-q', '-b', 'task/1-x', taskTree);
    lockFile = path.join(git(taskTree, 'rev-parse', '--absolute-git-dir'), 'claude-writer.json');
  });
  const bashIn = (cwd: string, command: string, session = 'tree-A') => ({ tool_name: 'Bash', tool_input: { command }, cwd, session_id: session });
  // Git Bash spelling of a Windows path: C:\x\y -> /c/x/y
  const posix = (p: string) => (process.platform === 'win32' ? p.replace(/^([A-Za-z]):[\\/]/, (_m, d: string) => `/${d.toLowerCase()}/`).replace(/\\/g, '/') : p);

  it.each([
    ['git -C "<main>" commit -am x', (m: string) => `git -C "${m}" commit -am x`],
    ["git -C '<main>' merge task/1-x", (m: string) => `git -C '${m}' merge task/1-x`],
    ['git -C "<main>" push', (m: string) => `git -C "${m}" push`],
    ['cd "<main>" && git commit -m x', (m: string) => `cd "${m}" && git commit -m x`],
    ['git -C "</c/... main>" commit -m x', (m: string) => `git -C "${posix(m)}" commit -m x`],
    ['bash -c "git -C \'<main>\' commit -m x"', (m: string) => `bash -c "git -C '${m}' commit -m x"`],
    // re-review: pulling a task branch into a tree on main; cmd's "cd /d <dir>"
    ['git -C "<main>" pull . task/1-x', (m: string) => `git -C "${m}" pull . task/1-x`],
    ['git -C "<main>" pull --no-rebase origin task/1-x', (m: string) => `git -C "${m}" pull --no-rebase origin task/1-x`],
    ['cmd //c "cd /d \\"<main>\\" && git merge task/1-x"', (m: string) => `cmd //c "cd /d \\"${m}\\" && git merge task/1-x"`],
    ['cmd //c "cd /d <main, unquoted> && git merge task/1-x"', (m: string) => `cmd //c "cd /d ${m} && git merge task/1-x"`],
  ])('denies %s from a task-branch cwd', (_label, make) => {
    const r = check('project', bashIn(taskTree, make(mainTree)));
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('is on main');
  });

  it('allows a builder in the main checkout to commit in its own task tree', () => {
    expect(check('project', bashIn(taskTree, 'git commit -m x')).decision).toBe('allow');
    expect(check('project', bashIn(mainTree, `git -C "${taskTree}" commit -m x`)).decision).toBe('allow');
    expect(check('project', bashIn(mainTree, `cd "${taskTree}" && git commit -m x`)).decision).toBe('allow');
    expect(check('project', bashIn(mainTree, 'git commit -m x')).decision).toBe('deny'); // control: the main checkout is on main
  });

  it('allows reads, syncs and task-branch pushes from a tree on main (re-review)', () => {
    expect(check('project', bashIn(mainTree, 'git pull . task/1-x')).decision).toBe('deny');
    expect(check('project', bashIn(taskTree, `git -C "${mainTree}" pull`)).decision).toBe('allow'); // a sync of main
    expect(check('project', bashIn(taskTree, `git -C "${mainTree}" pull --ff-only origin main`)).decision).toBe('allow');
    expect(check('project', bashIn(mainTree, 'git merge-base HEAD task/1-x')).decision).toBe('allow');
    expect(check('project', bashIn(mainTree, 'git push -u origin task/1-x')).decision).toBe('allow');
    expect(check('project', bashIn(mainTree, 'git push origin HEAD')).decision).toBe('deny'); // HEAD is main here
  });

  it('locks the tree the command changes, checks shell writes, and lets only the holder free the lock', () => {
    // Session A edits the main checkout; session B (a fresh builder whose shell sits in the main checkout) commits in its tree.
    expect(hookStdin('project', { tool_name: 'Write', tool_input: { file_path: path.join(mainTree, 'notes.txt'), content: 'x' }, cwd: mainTree, session_id: 'tree-A' })).toBe('allow');
    expect(hookStdin('project', bashIn(mainTree, `git -C "${taskTree}" add a.txt`, 'tree-B'))).toBe('allow');
    expect((JSON.parse(readFileSync(lockFile, 'utf8')) as { session_id: string }).session_id).toBe('tree-B');

    // Session A may not change B's tree, whichever way it names it.
    expect(hookStdin('project', bashIn(mainTree, `git -C "${taskTree}" commit -m x`))).toBe('deny');
    expect(hookStdin('project', bashIn(mainTree, `cd "${taskTree}" && git add a.txt`))).toBe('deny');
    // Shell writes in B's tree are refused for A, allowed for B.
    for (const command of ['sed -i s/1/2/ a.txt', "cat > a.txt <<'EOF'\nx\nEOF", 'echo 2 >> a.txt', 'npm install']) {
      expect(hookStdin('project', bashIn(taskTree, command, 'tree-A')), command).toBe('deny');
      expect(hookStdin('project', bashIn(taskTree, command, 'tree-B')), command).toBe('allow');
    }

    // Only the holder frees the lock; nobody edits the lock file directly.
    const release = `node .claude/hooks/guard.mjs release-lock "${taskTree}"`;
    const deniedRelease = check('project', bashIn(mainTree, release, 'tree-A'));
    expect(deniedRelease.decision).toBe('deny');
    expect(deniedRelease.reason).toContain('! node .claude/hooks/guard.mjs release-lock');
    expect(check('project', bashIn(mainTree, `rm "${lockFile}"`, 'tree-B')).decision).toBe('deny');
    expect(check('project', { tool_name: 'Write', tool_input: { file_path: lockFile, content: '{}' }, cwd: taskTree, session_id: 'tree-B' }).decision).toBe('deny');
    expect(check('project', bashIn(mainTree, release, 'tree-B')).decision).toBe('allow');

    // The handoff flow: B frees its own lock as its last step, then a fresh session (A) recovers in that tree.
    expect(run(GUARD, ['release-lock', taskTree]).stdout).toContain('released');
    expect(hookStdin('project', bashIn(taskTree, 'git add a.txt', 'tree-fresh'))).toBe('allow');
    expect((JSON.parse(readFileSync(lockFile, 'utf8')) as { session_id: string }).session_id).toBe('tree-fresh');
  });

  // Re-review: shell writes were checked against the session's folder only, so a write that names a file in another
  // session's tree got through (safety), and a session whose shell starts in a held tree could not work in its own
  // tree (usability). Now each path the command writes to is checked against the lock of the tree that holds it.
  it('checks the lock of each path a shell write names, not the session folder', () => {
    const mainLock = path.join(git(mainTree, 'rev-parse', '--absolute-git-dir'), 'claude-writer.json');
    const hold = (file: string, session: string) => writeFileSync(file, JSON.stringify({ session_id: session, at: new Date().toISOString(), cwd: '' }));
    hold(mainLock, 'tree-A');
    hold(lockFile, 'tree-B');
    const outside = scratch('outside');
    const t = (f: string) => path.join(taskTree, f);
    const ps = (cwd: string, command: string, session: string) => ({ tool_name: 'PowerShell', tool_input: { command }, cwd, session_id: session });

    // A works in the main tree and names files in B's tree.
    for (const command of [
      `echo 2 > "${t('a.txt')}"`,
      `echo 2>"${t('a.txt')}"`,
      `sed -i s/1/2/ "${t('a.txt')}"`,
      `cp a.txt "${t('b.txt')}"`,
      `mv "${t('a.txt')}" "${path.join(outside, 'a.txt')}"`,
      `npm run build 2>&1 | tee "${t('build.log')}"`,
      `cat > "${posix(t('c.txt'))}" <<'EOF'\nx\nEOF`,
      `touch "${t('d.txt')}"`,
    ]) expect(check('project', bashIn(mainTree, command, 'tree-A')).decision, command).toBe('deny');
    for (const command of [
      `Set-Content -Path "${t('a.txt')}" -Value 2`,
      `Set-Content "${t('a.txt')}" 2`,
      `"x" | Out-File -FilePath "${t('a.txt')}"`,
      `Add-Content -Value 2 "${t('a.txt')}"`,
      `Copy-Item a.txt -Destination "${t('b.txt')}"`,
    ]) expect(check('project', ps(mainTree, command, 'tree-A')).decision, command).toBe('deny');

    // B's shell starts in A's tree; B works in its own tree and writes outside any tree.
    for (const command of [
      `cd "${taskTree}" && npm ci`,
      `cd "${taskTree}" && npm run test:unit > test-output.txt 2>&1`,
      `cd "${taskTree}" && sed -i s/a/b/ a.txt`,
      `git -C "${taskTree}" diff > "${path.join(outside, 'x.diff')}"`,
      `echo 2 > "${t('a.txt')}"`,
      `cp "${path.join(mainTree, 'a.txt')}" "${t('copy.txt')}"`, // reading A's tree is fine
    ]) expect(check('project', bashIn(mainTree, command, 'tree-B')).decision, command).toBe('allow');
    expect(check('project', ps(mainTree, `Set-Content -Path "${t('a.txt')}" -Value 2`, 'tree-B')).decision).toBe('allow');
    // Control: B writing into A's tree is still refused, by a relative path in the shared folder too.
    expect(check('project', bashIn(mainTree, 'echo x > notes.txt', 'tree-B')).decision).toBe('deny');
    expect(check('project', bashIn(taskTree, `echo x > "${path.join(mainTree, 'notes.txt')}"`, 'tree-B')).decision).toBe('deny');
  });
});

// ---- git pre-push hook -------------------------------------------------------------------------
// The real git hook, installed by the real installer into a clone of a temp bare remote, refusing real pushes.
const INSTALLER = path.join(HOOKS, 'install-git-hooks.mjs');
const HOOK_SOURCE = path.join(ROOT, '.claude', 'git-hooks', 'pre-push');

function gitTry(cwd: string, ...args: string[]): { status: number | null; out: string } {
  const r = spawnSync('git', ['-c', 'user.name=devflow-test', '-c', 'user.email=devflow@test.invalid', ...args], { cwd, encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe('git pre-push hook (temp bare remote, real pushes)', () => {
  let base: string;
  let remote: string;
  let clone: string;
  const remoteSha = (ref: string) => git(remote, 'rev-parse', ref);
  const commit = (cwd: string, msg: string) => git(cwd, 'commit', '-q', '--allow-empty', '-m', msg);

  beforeAll(() => {
    base = scratch('prepush');
    remote = path.join(base, 'remote.git');
    clone = path.join(base, 'clone');
    git(base, 'init', '-q', '--bare', remote);
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(base, 'clone', '-q', remote, clone);
    git(clone, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    commit(clone, 'first');
    git(clone, 'push', '-q', 'origin', 'main', 'main:dev/m0-lean-slice'); // before the hook exists
    const r = run(INSTALLER, [], { cwd: clone });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('pre-push hook installed');
  });

  it('refuses every spelling of a push to main, and its deletion', () => {
    const before = remoteSha('main');
    git(clone, 'checkout', '-q', '-b', 'task/1-x');
    commit(clone, 'task work');
    const attempts: [string, () => { status: number | null; out: string }][] = [
      ['git push origin HEAD:main', () => gitTry(clone, 'push', 'origin', 'HEAD:main')],
      ['git push origin HEAD:refs/heads/main', () => gitTry(clone, 'push', 'origin', 'HEAD:refs/heads/main')],
      ['git push origin HEAD:heads/main', () => gitTry(clone, 'push', 'origin', 'HEAD:heads/main')],
      ['git push --force origin HEAD:main', () => gitTry(clone, 'push', '--force', 'origin', 'HEAD:main')],
      ['git -c remote.origin.push=HEAD:main push origin', () => gitTry(clone, '-c', 'remote.origin.push=HEAD:main', 'push', 'origin')],
      ['bash -c "git push origin HEAD:main"', () => {
        const r = spawnSync('bash', ['-c', 'git push origin HEAD:main'], { cwd: clone, encoding: 'utf8' });
        return { status: r.status, out: `${r.stdout}${r.stderr}` };
      }],
      ['git push origin --delete main', () => gitTry(clone, 'push', 'origin', '--delete', 'main')],
    ];
    for (const [label, attempt] of attempts) {
      const r = attempt();
      expect(r.status, `${label}: ${r.out}`).not.toBe(0);
      expect(r.out, label).toContain('[pre-push] Refused');
      expect(r.out, label).toContain('! git push --no-verify');
      expect(remoteSha('main'), label).toBe(before);
    }
    // the plain spelling, from main itself
    git(clone, 'checkout', '-q', 'main');
    commit(clone, 'direct to main');
    const plain = gitTry(clone, 'push', 'origin', 'main');
    expect(plain.status).not.toBe(0);
    expect(plain.out).toContain('would update main');
    expect(remoteSha('main')).toBe(before);
    git(clone, 'reset', '-q', '--hard', 'origin/main');
  });

  it('refuses deleting or rewriting dev/m0-lean-slice and allows a fast-forward', () => {
    const start = remoteSha('dev/m0-lean-slice');
    for (const spec of [['--delete', 'dev/m0-lean-slice'], [':dev/m0-lean-slice']]) {
      const r = gitTry(clone, 'push', 'origin', ...spec);
      expect(r.status, r.out).not.toBe(0);
      expect(r.out).toContain('would delete dev/m0-lean-slice');
      expect(remoteSha('dev/m0-lean-slice')).toBe(start);
    }

    git(clone, 'checkout', '-q', '-b', 'ff', 'origin/dev/m0-lean-slice');
    commit(clone, 'builds on dev');
    const ff = gitTry(clone, 'push', 'origin', 'HEAD:dev/m0-lean-slice');
    expect(ff.status, ff.out).toBe(0);
    const advanced = git(clone, 'rev-parse', 'HEAD');
    expect(remoteSha('dev/m0-lean-slice')).toBe(advanced);

    git(clone, 'checkout', '-q', '-b', 'rewrite', start);
    commit(clone, 'diverges from dev');
    for (const args of [['--force', 'origin', 'HEAD:dev/m0-lean-slice'], ['origin', '+HEAD:dev/m0-lean-slice'], ['--force-with-lease', 'origin', 'HEAD:dev/m0-lean-slice']]) {
      const r = gitTry(clone, 'push', ...args);
      expect(r.status, r.out).not.toBe(0);
      expect(r.out).toContain('would rewrite dev/m0-lean-slice');
      expect(remoteSha('dev/m0-lean-slice')).toBe(advanced);
    }
  });

  it('refuses a forced push to dev when the remote commit is not known here (fetch first)', () => {
    const other = path.join(base, 'other');
    git(base, 'clone', '-q', '-b', 'dev/m0-lean-slice', remote, other); // no hook in this clone
    commit(other, 'someone else on dev');
    git(other, 'push', '-q', 'origin', 'HEAD:dev/m0-lean-slice');
    const theirs = remoteSha('dev/m0-lean-slice');
    git(clone, 'checkout', '-q', 'ff');
    commit(clone, 'stale base');
    const r = gitTry(clone, 'push', '--force', 'origin', 'HEAD:dev/m0-lean-slice');
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain('Fetch first');
    expect(remoteSha('dev/m0-lean-slice')).toBe(theirs);
  });

  it('allows pushing a task branch, from the clone and from a worktree of it', () => {
    git(clone, 'checkout', '-q', 'task/1-x');
    const r = gitTry(clone, 'push', '-u', 'origin', 'task/1-x');
    expect(r.status, r.out).toBe(0);
    expect(remoteSha('task/1-x')).toBe(git(clone, 'rev-parse', 'HEAD'));

    const wt = path.join(base, 'wt');
    git(clone, 'worktree', 'add', '-q', '-b', 'task/2-y', wt, 'origin/dev/m0-lean-slice');
    const check = run(INSTALLER, ['--check'], { cwd: wt });
    expect(check.status, check.stdout).toBe(0); // the worktree uses the clone's common hooks folder
    commit(wt, 'worktree work');
    expect(gitTry(wt, 'push', 'origin', 'task/2-y').status).toBe(0);
    const toMain = gitTry(wt, 'push', 'origin', 'HEAD:main');
    expect(toMain.status).not.toBe(0);
    expect(toMain.out).toContain('[pre-push] Refused');
  });

  it('installer: idempotent, refuses a different hook without --force, refuses when core.hooksPath is set', () => {
    const again = run(INSTALLER, [], { cwd: clone });
    expect(again.status).toBe(0);
    expect(again.stdout).toContain('already installed');

    const own = scratch('own-hook');
    git(own, 'init', '-q');
    const target = path.join(git(own, 'rev-parse', '--absolute-git-dir'), 'hooks', 'pre-push');
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, '#!/bin/sh\nexit 0\n');
    const refused = run(INSTALLER, [], { cwd: own });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('A different pre-push hook already exists');
    expect(readFileSync(target, 'utf8')).toBe('#!/bin/sh\nexit 0\n');
    expect(run(INSTALLER, ['--check'], { cwd: own }).status).toBe(1);
    const forced = run(INSTALLER, ['--force'], { cwd: own });
    expect(forced.status, forced.stderr).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe(readFileSync(HOOK_SOURCE, 'utf8').replace(/\r\n/g, '\n'));

    const redirected = scratch('hookspath');
    git(redirected, 'init', '-q');
    git(redirected, 'config', 'core.hooksPath', 'elsewhere');
    const r = run(INSTALLER, [], { cwd: redirected });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('core.hooksPath');
  });

  it('protects consolidation/candidate like the legacy branch: creating and fast-forwarding allowed, deleting and rewriting refused', () => {
    git(clone, 'checkout', '-q', '-B', 'cand', 'origin/main');
    const created = gitTry(clone, 'push', 'origin', 'HEAD:consolidation/candidate');
    expect(created.status, created.out).toBe(0);
    const start = remoteSha('consolidation/candidate');
    for (const spec of [['--delete', 'consolidation/candidate'], [':consolidation/candidate']]) {
      const r = gitTry(clone, 'push', 'origin', ...spec);
      expect(r.status, r.out).not.toBe(0);
      expect(r.out).toContain('would delete consolidation/candidate');
      expect(r.out).toContain('! git push --no-verify');
    }
    commit(clone, 'builds on the candidate');
    expect(gitTry(clone, 'push', 'origin', 'HEAD:consolidation/candidate').status).toBe(0);
    const advanced = remoteSha('consolidation/candidate');
    expect(advanced).not.toBe(start);
    git(clone, 'checkout', '-q', '-B', 'cand-rewrite', start);
    commit(clone, 'diverges from the candidate');
    const r = gitTry(clone, 'push', '--force', 'origin', 'HEAD:consolidation/candidate');
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain('would rewrite consolidation/candidate');
    expect(remoteSha('consolidation/candidate')).toBe(advanced);
  });

  it('installer: replaces an older copy of this hook without --force, never a newer one', () => {
    const repo = scratch('hook-upgrade');
    git(repo, 'init', '-q');
    const target = path.join(git(repo, 'rev-parse', '--absolute-git-dir'), 'hooks', 'pre-push');
    mkdirSync(path.dirname(target), { recursive: true });
    const current = readFileSync(HOOK_SOURCE, 'utf8').replace(/\r\n/g, '\n');
    const older = current.replace(/^# devflow-hook-version: \d+\n/m, '').replace('consolidation/candidate', 'x');
    writeFileSync(target, older);
    expect(run(INSTALLER, ['--check'], { cwd: repo }).stdout).toContain('outdated');
    const up = run(INSTALLER, [], { cwd: repo });
    expect(up.status, up.stderr).toBe(0);
    expect(up.stdout).toContain('replaced (older version)');
    expect(readFileSync(target, 'utf8')).toBe(current);
    const newer = current.replace(/^# devflow-hook-version: (\d+)$/m, (_m, n: string) => `# devflow-hook-version: ${Number(n) + 1}`);
    writeFileSync(target, newer);
    const down = run(INSTALLER, [], { cwd: repo });
    expect(down.status).toBe(1);
    expect(readFileSync(target, 'utf8')).toBe(newer);
  });

  it('the hook file is POSIX sh with LF line endings', () => {
    const text = readFileSync(HOOK_SOURCE, 'utf8');
    expect(text.startsWith('#!/bin/sh\n')).toBe(true);
    expect(text).not.toContain('\r');
  });

  it('SessionStart: one line of context when the hook is missing, nothing when it is installed', () => {
    const bare = scratch('no-hook');
    git(bare, 'init', '-q');
    const missing = run(INSTALLER, ['--session-start'], { input: JSON.stringify({ cwd: bare, hook_event_name: 'SessionStart' }) });
    expect(missing.status).toBe(0);
    const out = JSON.parse(missing.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(out.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(out.hookSpecificOutput.additionalContext).toContain('! node .claude/hooks/install-git-hooks.mjs');
    expect(out.hookSpecificOutput.additionalContext.split('\n')).toHaveLength(1);
    const installed = run(INSTALLER, ['--session-start'], { input: JSON.stringify({ cwd: clone }) });
    expect(installed.status).toBe(0);
    expect(installed.stdout).toBe('');
    expect(run(INSTALLER, ['--session-start'], { input: JSON.stringify({ cwd: scratch('not-a-repo') }) }).stdout).toBe('');
  });
});

// ---- handoff draft -----------------------------------------------------------------------------
describe('handoff draft', () => {
  const facts = {
    branch: 'task/12-demo', issue: '12', head: 'abc1234 wip: demo', worktree: '/w/.worktrees/12-demo',
    upstream: 'origin/task/12-demo', ahead: 0, behind: 0, uncommitted: [], changedVsBase: ['src/x.ts | 3 ++-'],
    base: 'origin/dev/m0-lean-slice', contextTokens: 101_234,
  };

  it('renders every heading with TODO placeholders and invents no test results', () => {
    const r = run(HANDOFF, ['--facts', JSON.stringify(facts)]);
    expect(r.status, r.stderr).toBe(0);
    const out = r.stdout;
    for (const heading of ['**Commit:**', '### Uncommitted files', '### Tests run', '### Blockers', '### Exact next action', '### Focus for the next session', '### Recover']) {
      expect(out).toContain(heading);
    }
    expect(out.match(/^TODO/gm)?.length).toBe(5);
    expect(out).toContain('pushed, in sync with `origin/task/12-demo`'); // numeric 0 ahead means in sync
    expect(out).toContain('101k tokens');
    expect(out).toContain('/recover 12');
    expect(out).not.toMatch(/\d+\s+(passed|failed)|Test Files\s+\d/i);
  });

  it('lists the uncommitted files of a real repo, keeping the porcelain status column', () => {
    const repo = scratch('handoff');
    git(repo, 'init', '-q');
    writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-q', '-m', 'first');
    writeFileSync(path.join(repo, 'a.txt'), 'two\n');
    writeFileSync(path.join(repo, 'new.txt'), 'new\n');

    const r = run(HANDOFF, [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('- ` M a.txt`');
    expect(r.stdout).toContain('- `?? new.txt`');
    expect(r.stdout).toMatch(/\*\*Commit:\*\* `[0-9a-f]{7,} first`/);
    expect(r.stdout).toContain('**not pushed** (no upstream)');

    const out = path.join(repo, 'nested', 'handoffs', 'draft.md');
    const written = run(HANDOFF, ['--out', out], { cwd: repo });
    expect(written.status, written.stderr).toBe(0);
    expect(readFileSync(out, 'utf8')).toContain('### Exact next action');

    // Review: run from another folder (a subagent's shell resets to the coordinator's), --worktree names the task's tree
    // and a relative --out lands inside it.
    const elsewhere = run(HANDOFF, ['--worktree', repo, '--out', path.join('.claude', 'handoffs', 'x.md')], { cwd: ROOT });
    expect(elsewhere.status, elsewhere.stderr).toBe(0);
    const draft = readFileSync(path.join(repo, '.claude', 'handoffs', 'x.md'), 'utf8');
    expect(draft).toContain('- ` M a.txt`');
    expect(draft).toMatch(/\*\*Commit:\*\* `[0-9a-f]{7,} first`/);
  });
});

// ---- committed configuration -------------------------------------------------------------------
describe('workflow configuration', () => {
  it('settings.json wires the status line, the guard, the meter, the deny list and the compact backstop', () => {
    const s = JSON.parse(readFileSync(path.join(ROOT, '.claude', 'settings.json'), 'utf8')) as {
      statusLine: { type: string; command: string };
      autoCompactWindow: number;
      permissions: { deny: string[] };
      hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]>;
    };
    expect(s.statusLine).toMatchObject({ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/context-meter.mjs" statusline' });
    expect(s.autoCompactWindow).toBe(300_000); // at the meter's 300k ceiling (#343, #347)
    expect(s.hooks.PreToolUse?.[0]).toMatchObject({ matcher: 'Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit|mcp__.*' });
    expect(s.hooks.PreToolUse?.[0]?.hooks[0]?.command).toBe('node "$CLAUDE_PROJECT_DIR/.claude/hooks/guard.mjs" project');
    expect(s.hooks.PostToolUse?.[0]?.matcher).toBe('*');
    expect(s.hooks.PostToolUse?.[0]?.hooks[0]?.command).toContain('context-meter.mjs" hook');
    expect(s.hooks.UserPromptSubmit?.[0]?.hooks[0]?.command).toContain('context-meter.mjs" hook');
    // SessionStart installs a missing pre-push hook and prints task.mjs status --brief (test/devflow.session-hooks.test.ts).
    expect(s.hooks.SessionStart?.[0]?.hooks[0]?.command).toBe('node "$CLAUDE_PROJECT_DIR/.claude/hooks/session-start.mjs"');
    expect(s.hooks.PostToolUse?.[0]?.hooks[1]?.command).toBe('node "$CLAUDE_PROJECT_DIR/.claude/hooks/checkpoint-nudge.mjs"');
    expect(s.permissions.deny).toEqual(expect.arrayContaining([
      'Bash(git push origin main *)', 'Bash(git push origin HEAD:main *)', 'Bash(gh pr merge *)',
      'Bash(git push --force origin dev/m0-lean-slice *)', 'Bash(bash ops/pilot-linux/deploy.sh *)', 'Bash(npm publish *)',
      'Bash(git push --force origin main *)', 'Bash(git push origin --delete main *)', 'Bash(git push origin --delete consolidation/candidate *)',
      'Bash(bash ops/github/apply-protection.sh *)', 'Bash(bash ops/pilot-linux/upgrade-cloud.sh *)',
    ]));
  });

  it.each(['coordinator', 'builder', 'reviewer', 'qa', 'ops'])('agent %s: frontmatter, size and tool limits', (name) => {
    const text = readFileSync(path.join(ROOT, '.claude', 'agents', `${name}.md`), 'utf8');
    expect(text.split('\n').filter((l, i, a) => i < a.length - 1 || l !== '').length).toBeLessThanOrEqual(40);
    const front = /^---\n([\s\S]*?)\n---\n/.exec(text.replace(/\r\n/g, '\n'))?.[1] ?? '';
    expect(front).toMatch(new RegExp(`^name: ${name}$`, 'm'));
    expect(front).toMatch(/^description: \S/m);
    if (name === 'reviewer' || name === 'qa') {
      expect(front).toMatch(/^tools: Read, Grep, Glob, Bash, StructuredOutput$/m); // StructuredOutput: --json-schema output (supervisor)
      expect(front).toMatch(/^disallowedTools: Edit, Write, MultiEdit, NotebookEdit, Agent$/m);
      // No permissionMode: they inherit the session's mode so qa can run tests; read-only comes from tools + guard.
      expect(front).not.toMatch(/^permissionMode:/m);
      expect(front).toContain(`command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/guard.mjs" readonly'`);
      expect(front).toContain('matcher: "Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit|mcp__.*"');
    }
    if (name === 'builder' || name === 'ops') expect(front).toMatch(/^disallowedTools: Agent$/m);
    // ops compacts at its 300k ceiling (#343, #347), where it also hands off (#359).
    if (name === 'ops') expect(front).toMatch(/^autoCompactWindow: 300000$/m);
    else expect(front).not.toMatch(/^autoCompactWindow:/m);
    if (name === 'coordinator') expect(front).toMatch(/^model: inherit$/m);
  });
});
