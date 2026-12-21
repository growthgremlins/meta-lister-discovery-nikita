import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface CommittedCopy {
  /** The environment for every git call and release run on the folder. A real checkout gets `process.env` as it is. */
  env: NodeJS.ProcessEnv;
  /** Removes the scratch repository. It does nothing in a real checkout. */
  cleanup(): void;
}

/**
 * A release needs a commit: it records `git rev-parse HEAD` and puts `git archive` of that commit in the cloud bundle.
 * A `git archive` copy of the code (the G10 VM, issue #24) has no repository. There, the files of the copy are committed
 * to a scratch repository outside the copy, and git is pointed at it through the returned environment. The copy itself is
 * not changed, and the release script still refuses to build without a commit.
 *
 * `label` names the calling test file in the commit message. The scratch folder is named meta-lister-* so
 * test/setup/temp-cleanup.ts removes one that a killed run left behind.
 */
export function commitACopyWithoutARepository(root: string, label: string): CommittedCopy {
  // An empty prefix means `root` is the top of a work tree. A copy inside some other repository does not count.
  const top = spawnSync('git', ['rev-parse', '--show-prefix'], { cwd: root, encoding: 'utf8' });
  if (top.status === 0 && top.stdout.trim() === '') return { env: process.env, cleanup: () => undefined };
  const scratch = mkdtempSync(path.join(tmpdir(), 'meta-lister-release-nogit-'));
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_DIR: path.join(scratch, '.git'), GIT_WORK_TREE: root };
  // core.autocrlf=false, as the release's own `git archive`: the commit holds the bytes that are on disk.
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=release test', '-c', 'user.email=release-test@invalid', ...args], { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '--no-gpg-sign', '--no-verify', '-m', `The files of this copy, for ${label}`);
  return { env, cleanup: () => rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) };
}
