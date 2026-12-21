#!/usr/bin/env node
// Prints a handoff draft with the mechanical facts filled in (used by the task-handoff skill).
//   node .claude/hooks/handoff-draft.mjs [--worktree <dir>] [--transcript <path>] [--base origin/main] [--out <file>]
// --base defaults to origin/<base> from DREIDAS_BASE or .github/devflow.json (else origin/main).
//   node .claude/hooks/handoff-draft.mjs --facts '<json>'   <- render from mock facts (tests)
// --worktree names the task's worktree (default: the current folder; a subagent's shell may sit elsewhere).
// --out writes the draft to a file (creating its folder) instead of printing it; a relative --out is inside the worktree.
// Test results, blockers, the next action and the focus are left as TODO for the agent: never guessed.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tokensFromTranscript } from './context-meter.mjs';

// trimEnd, not trim: `git status --porcelain` lines start with a status column that may be a space.
function gitIn(dir, args) {
  try { return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trimEnd(); }
  catch { return ''; }
}

export function defaultBase(worktree = '.') {
  if (process.env.DREIDAS_BASE) return `origin/${process.env.DREIDAS_BASE}`;
  try { return `origin/${JSON.parse(readFileSync(join(resolve(worktree), '.github', 'devflow.json'), 'utf8')).base || 'main'}`; } catch { return 'origin/main'; }
}

export function collect({ base, transcript, worktree = '.' } = {}) {
  base ??= defaultBase(worktree);
  const git = (args) => gitIn(resolve(worktree), args);
  const branch = git(['branch', '--show-current']) || '(detached)';
  const upstream = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const counts = upstream ? git(['rev-list', '--left-right', '--count', `${upstream}...HEAD`]).split(/\s+/) : [];
  return {
    branch,
    issue: (branch.match(/^task\/(\d+)-/) ?? [])[1] ?? null,
    head: git(['log', '-1', '--format=%h %s']),
    worktree: git(['rev-parse', '--show-toplevel']),
    upstream: upstream || null,
    behind: counts[0] ?? null,
    ahead: counts[1] ?? null,
    uncommitted: git(['status', '--porcelain']).split('\n').filter(Boolean),
    changedVsBase: git(['diff', '--stat', `${base}...HEAD`]).split('\n').filter(Boolean),
    base,
    contextTokens: transcript ? tokensFromTranscript(transcript) : null,
  };
}

export function render(f) {
  const list = (a, none) => (a && a.length ? a.map((l) => `- \`${l}\``).join('\n') : `- ${none}`);
  const ahead = f.ahead == null ? null : String(f.ahead);
  const behind = f.behind == null ? null : String(f.behind);
  const push = !f.upstream ? '**not pushed** (no upstream)'
    : ahead === '0' ? `pushed, in sync with \`${f.upstream}\``
    : `**${ahead ?? '?'} commit(s) not pushed** to \`${f.upstream}\``;
  return `## Handoff: ${f.issue ? `issue #${f.issue}` : 'no issue in branch name'} · \`${f.branch}\`

**Commit:** \`${f.head}\` · ${push}${behind && behind !== '0' ? ` · ${behind} behind upstream` : ''}
**Worktree:** \`${f.worktree}\`
**Context at handoff:** ${f.contextTokens ? `${Math.round(f.contextTokens / 1000)}k tokens` : 'not measured'}

### Uncommitted files (must be empty before handing off)
${list(f.uncommitted, 'none')}

### Changed vs \`${f.base}\`
${list(f.changedVsBase, 'no changes')}

### Tests run (real output only)
TODO: exact commands and their summary lines, or "not run".

### Verified / not verified
TODO

### Blockers
TODO: with evidence and who can clear them, or "none".

### Exact next action
TODO: one concrete command or edit, and the file or test it starts with.

### Focus for the next session
TODO: what the owner or the handoff request asked the next session to focus on, or "none given".

### Recover
Open a fresh session in \`${f.worktree}\` and type \`/recover${f.issue ? ` ${f.issue}` : ''}\`.
`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const a = process.argv.slice(2);
  const opt = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
  const worktree = opt('--worktree') ?? '.';
  const facts = opt('--facts') ? JSON.parse(opt('--facts')) : collect({ base: opt('--base'), transcript: opt('--transcript'), worktree });
  const text = render(facts);
  const out = opt('--out') && resolve(worktree, opt('--out'));
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, text);
    console.log(`wrote ${out}`);
  } else {
    process.stdout.write(text);
  }
}
