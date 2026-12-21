import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';

/**
 * TEST FIXTURE: a root-owned, root-provisioned lock root, exactly the production layout the G10 V3 run proved safe
 * (gate 5): every directory from / down to the root is owned by root and not writable by group/other, and each anchor is
 * a root-owned 0644 regular file named after the profile's canonical path. Only root can make one, so the fixture uses
 * passwordless sudo (the G10 VM's metalister user and GitHub's Linux runners have it).
 *
 * Without sudo these tests are skipped with a visible reason; DREIDAS_REQUIRE_PRIVILEGED_TESTS=1 turns that skip into a
 * failure so a validation run can never pass by skipping them.
 */
export function privilegedLockTests(): { available: true } | { available: false; reason: string } {
  if (process.platform !== 'linux') return { available: false, reason: 'not Linux' };
  if (process.getuid?.() === 0) return { available: false, reason: 'running as root: a worker must not run as root' };
  const probe = spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore' });
  if (probe.status !== 0) return { available: false, reason: 'passwordless sudo is not available' };
  return { available: true };
}

export function requirePrivilegedOrSkip(): boolean {
  const state = privilegedLockTests();
  if (state.available) return true;
  if (process.env['DREIDAS_REQUIRE_PRIVILEGED_TESTS'] === '1' && process.platform === 'linux') {
    throw new Error(`privileged lock tests are required here but cannot run: ${state.reason}`);
  }
  console.warn(`[lock-root fixture] skipping privileged lock tests: ${state.reason}`);
  return false;
}

export function sudo(...args: string[]): void {
  const run = spawnSync('sudo', ['-n', ...args], { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`sudo ${args.join(' ')} failed (${run.status}): ${run.stderr}`);
}

export function anchorFileName(profilePath: string): string {
  return `${createHash('sha256').update(resolve(profilePath)).digest('hex')}.lock`;
}

export class ProvisionedLockRoot {
  private constructor(readonly path: string) {}

  /** A fresh root-owned 0755 directory under /run (root-owned, 0755 all the way up). */
  static create(parent = '/run'): ProvisionedLockRoot {
    const path = `${parent}/dreidas-locktest-${randomBytes(6).toString('hex')}`;
    sudo('install', '-d', '-o', 'root', '-g', 'root', '-m', '0755', path);
    return new ProvisionedLockRoot(path);
  }

  /** What enrollment does as root: one 0644 root-owned anchor per exact canonical profile path. */
  provision(...profilePaths: string[]): void {
    for (const profile of profilePaths) {
      sudo('install', '-m', '0644', '-o', 'root', '-g', 'root', '/dev/null', `${this.path}/${anchorFileName(profile)}`);
    }
  }

  anchorPath(profilePath: string): string {
    return `${this.path}/${anchorFileName(profilePath)}`;
  }

  remove(): void {
    sudo('rm', '-rf', '--one-file-system', this.path);
  }
}
