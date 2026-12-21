// Git through spawnSync (no shell). The supervisor never force-pushes, never uses --no-verify and never touches the
// protected branches; push() refuses them itself as a last check.
import { spawnSync } from 'node:child_process';
import { isProtectedBranch } from './config.mjs';

export class GitError extends Error {
  constructor(args, out) {
    super(`git ${args.join(' ')} failed (${out.code}): ${out.stderr || out.stdout}`);
    this.out = out;
  }
}

/** `raw` keeps stdout exactly as git wrote it (for -z output: a path may begin or end with a space). */
export function git(cwd, args, { allowFail = false, timeoutMs = 120_000, raw = false } = {}) {
  const r = spawnSync('git', args, {
    cwd, encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const stdout = r.stdout ?? '';
  const out = { code: r.status ?? -1, stdout: raw ? stdout : stdout.trim(), stderr: (r.stderr ?? '').trim() || (r.error ? String(r.error.message) : '') };
  if (!allowFail && out.code !== 0) throw new GitError(args, out);
  return out;
}

/**
 * Every path that `from...to` changes, verbatim: no rename detection (a rename lists its source, which plain
 * `--name-only` leaves out) and -z (git C-quotes a name with `"`, `\` or a control character otherwise).
 * Returns { files } or { error }.
 */
export function changedPaths(cwd, from, to) {
  const r = git(cwd, ['diff', '--name-only', '--no-renames', '--no-relative', '-z', `${from}...${to}`, '--'], { allowFail: true, raw: true });
  return r.code === 0 ? { files: r.stdout.split('\0').filter(Boolean) } : { error: r.stderr || `git diff exited ${r.code}` };
}

export const revParse = (cwd, ref) => git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true }).stdout || null;
export const isAncestor = (cwd, a, b) => git(cwd, ['merge-base', '--is-ancestor', a, b], { allowFail: true }).code === 0;
/** Like isAncestor, but throws when git cannot tell (a missing commit or ref, a broken checkout) instead of saying no. */
export function ancestorOf(cwd, a, b) {
  const args = ['merge-base', '--is-ancestor', a, b];
  const r = git(cwd, args, { allowFail: true });
  if (r.code === 0 || r.code === 1) return r.code === 0;
  throw new GitError(args, r);
}
export const currentBranch = (cwd) => git(cwd, ['branch', '--show-current'], { allowFail: true }).stdout;
export const porcelain = (cwd) => git(cwd, ['status', '--porcelain', '--untracked-files=all']).stdout;
export const gitDir = (cwd) => git(cwd, ['rev-parse', '--absolute-git-dir'], { allowFail: true }).stdout || null;
export const commitCount = (cwd, base, head = 'HEAD') => Number(git(cwd, ['rev-list', '--count', `${base}..${head}`, '--']).stdout || 0);
export const branchExists = (cwd, branch) => Boolean(revParse(cwd, `refs/heads/${branch}`));

/** The worktree that has `branch` checked out, or null. */
export function worktreeOf(cwd, branch) {
  const r = git(cwd, ['worktree', 'list', '--porcelain'], { allowFail: true });
  if (r.code !== 0) return null;
  let wt = null;
  for (const line of r.stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) wt = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}`) return wt;
  }
  return null;
}

/** The commits on `to`'s first-parent line after `from`, newest first: {sha, parents[], subject}. */
export function firstParentLog(cwd, from, to) {
  const out = git(cwd, ['log', '--first-parent', '--format=%H%x09%P%x09%s', `${from}..${to}`, '--']).stdout;
  return out ? out.split('\n').map((line) => {
    const [sha, parents, ...subject] = line.split('\t');
    return { sha, parents: parents ? parents.split(' ') : [], subject: subject.join('\t') };
  }) : [];
}

/**
 * {ok, sha}: what a remote has for a full ref (sha null: no such ref); ok false when the remote could not be asked,
 * with git's `error` text.
 */
export function remoteRef(cwd, remote, ref) {
  const r = git(cwd, ['ls-remote', remote, ref], { allowFail: true, timeoutMs: 60_000 });
  if (r.code !== 0) return { ok: false, sha: null, error: r.stderr || r.stdout };
  const line = r.stdout.split('\n').find((l) => l.split(/\s+/)[1] === ref);
  return { ok: true, sha: line ? line.split(/\s+/)[0] : null };
}

/** The sha a remote has for a full ref, or null (also null when the remote cannot be reached; push then decides). */
export const remoteSha = (cwd, remote, ref) => remoteRef(cwd, remote, ref).sha;

/** The full ref a task branch is pushed to (#311): only task/<name>; any other branch is refused (throws). */
export function taskPushRef(branch) {
  const b = String(branch ?? '').replace(/^refs\/heads\//, '');
  if (!/^task\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(b) || b.includes('..') || b.endsWith('/') || b.endsWith('.lock')) {
    throw new Error(`refused: the task runner pushes only task/* branches, not "${branch}"`);
  }
  return `refs/heads/${b}`;
}

/** git push <remote> <sha>:<dstRef>: an explicit refspec, never forced, hooks never skipped. */
export function push(cwd, remote, sha, dstRef) {
  if (!dstRef.startsWith('refs/heads/')) throw new Error(`push needs a full destination ref, got ${dstRef}`);
  if (isProtectedBranch(dstRef)) throw new Error(`refused: the supervisor never pushes to ${dstRef}`);
  return git(cwd, ['push', remote, `${sha}:${dstRef}`], { allowFail: true, timeoutMs: 300_000 });
}
