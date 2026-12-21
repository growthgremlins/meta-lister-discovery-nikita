import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { validateLockRoot } from '../src/infrastructure/runtime/profile_lock.js';
import { findProfileProcesses, reconcileProfileWithProcesses, type ReconciliationResult } from '../src/infrastructure/runtime/process_reconciliation.js';
import {
  DEFAULT_INVENTORY_UNIT,
  inventoryIgnoreFromEnvironment,
  KernelProfileGuard,
  ProfileGuardConfigError,
  ProfileOwnershipError,
  profileGuardFromEnvironment,
  UnsafeDevelopmentProfileGuard,
} from '../src/worker/profile_guard.js';
import { ProvisionedLockRoot, requirePrivilegedOrSkip, sudo } from './helpers/lock-root.js';

const privileged = process.platform === 'linux' && requirePrivilegedOrSkip();
const contender = (path: string) => spawnSync('flock', ['-n', '-E', '73', path, 'true']).status;
/** 'gone' for an exited or zombie process (a zombie runs nothing and holds no files). */
function liveState(pid: number): 'alive' | 'gone' {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return /^\S+ \(.*\) [ZX] /s.test(stat) ? 'gone' : 'alive';
  } catch {
    return 'gone';
  }
}

describe('choosing the profile guard from the environment', () => {
  it('refuses to start without DREIDAS_LOCK_ROOT (no silent fallback)', () => {
    expect(() => profileGuardFromEnvironment({})).toThrow(/DREIDAS_LOCK_ROOT is not set|need Linux/);
  });
  it('allows the unsafe development guard only when asked for explicitly', () => {
    const guard = profileGuardFromEnvironment({ META_LISTER_UNSAFE_NO_PROFILE_LOCKS: '1' }, { username: 'dev', platform: 'win32' });
    expect(guard).toBeInstanceOf(UnsafeDevelopmentProfileGuard);
    expect(guard.kind).toBe('unsafe-development');
  });
  it('refuses the unsafe development guard for the deployed worker user, and when a lock root is also set', () => {
    expect(() => profileGuardFromEnvironment({ META_LISTER_UNSAFE_NO_PROFILE_LOCKS: '1' }, { username: 'meta-lister-worker' })).toThrow(/deployed worker/);
    expect(() => profileGuardFromEnvironment({ META_LISTER_UNSAFE_NO_PROFILE_LOCKS: '1', DREIDAS_LOCK_ROOT: '/srv/locks' }, { username: 'dev' })).toThrow(/both/);
  });
  it('on Linux allows the unsafe development guard only for test runs (NODE_ENV=test) and a known user', () => {
    const flag = { META_LISTER_UNSAFE_NO_PROFILE_LOCKS: '1' };
    expect(() => profileGuardFromEnvironment(flag, { username: 'dev', platform: 'linux' })).toThrow(/NODE_ENV=test/);
    expect(profileGuardFromEnvironment({ ...flag, NODE_ENV: 'test' }, { username: 'dev', platform: 'linux' }).kind).toBe('unsafe-development');
    expect(() => profileGuardFromEnvironment({ ...flag, NODE_ENV: 'test' }, { username: '', platform: 'linux' })).toThrow(/user/);
    expect(profileGuardFromEnvironment(flag, { username: 'dev', platform: 'win32' }).kind).toBe('unsafe-development');
  });
  it('treats any other value of the unsafe flag as unset', () => {
    expect(() => profileGuardFromEnvironment({ META_LISTER_UNSAFE_NO_PROFILE_LOCKS: 'true' }, { username: 'dev' })).toThrow(/DREIDAS_LOCK_ROOT is not set|need Linux/);
  });
});

describe("the inventory agent's browser in the process scan (META_LISTER_INVENTORY_UID, META_LISTER_INVENTORY_UNIT)", () => {
  /** What the guard hands the scan: its private reconcile(), the one place every scan of a guard goes through. */
  const scanWith = async (ignoreUnit?: { uid: number; unit: string }) => {
    const find = vi.fn(async () => ({ result: 'CLEAR' as ReconciliationResult, processes: [] }));
    const guard = new KernelProfileGuard({ lockRoot: { path: '/nowhere', dev: 0n, ino: 0n } as never, find, ...(ignoreUnit ? { ignoreUnit } : {}) });
    await (guard as unknown as { reconcile(dir: string): Promise<unknown> }).reconcile('/profiles/acc_1');
    return find.mock.calls[0] as unknown[];
  };

  it('with neither variable set there is no ignore spec, and the scan is called exactly as before (one argument)', async () => {
    expect(inventoryIgnoreFromEnvironment({})).toBeUndefined();
    expect(inventoryIgnoreFromEnvironment({ META_LISTER_INVENTORY_UID: '' })).toBeUndefined();
    expect(await scanWith()).toEqual(['/profiles/acc_1']);
  });
  it('the unit name alone skips nothing: the uid is what turns it on', () => {
    expect(inventoryIgnoreFromEnvironment({ META_LISTER_INVENTORY_UNIT: 'meta-lister-inventory.service' })).toBeUndefined();
  });
  it('the uid with the default unit name, or with the one given', () => {
    expect(DEFAULT_INVENTORY_UNIT).toBe('meta-lister-inventory.service');
    expect(inventoryIgnoreFromEnvironment({ META_LISTER_INVENTORY_UID: '991' })).toEqual({ uid: 991, unit: 'meta-lister-inventory.service' });
    expect(inventoryIgnoreFromEnvironment({ META_LISTER_INVENTORY_UID: '991', META_LISTER_INVENTORY_UNIT: '' })).toEqual({ uid: 991, unit: 'meta-lister-inventory.service' });
    expect(inventoryIgnoreFromEnvironment({ META_LISTER_INVENTORY_UID: '1204', META_LISTER_INVENTORY_UNIT: 'other-agent.service' })).toEqual({ uid: 1204, unit: 'other-agent.service' });
  });
  it.each([['0'], ['-1'], ['991 '], ['0991'], ['99x'], ['1e3'], ['meta-lister-inventory'], ['4294967295'], ['99999999999']])('refuses the uid %j (never root, never a name)', (uid) => {
    expect(() => inventoryIgnoreFromEnvironment({ META_LISTER_INVENTORY_UID: uid })).toThrow(ProfileGuardConfigError);
    expect(() => inventoryIgnoreFromEnvironment({ META_LISTER_INVENTORY_UID: uid })).toThrow(/META_LISTER_INVENTORY_UID/);
    // The whole guard refuses too, so the worker stops at its start (exit 2) instead of blocking launches later.
    expect(() => profileGuardFromEnvironment({ META_LISTER_INVENTORY_UID: uid, DREIDAS_LOCK_ROOT: '/var/lib/meta-lister-profile-locks' })).toThrow(/META_LISTER_INVENTORY_UID/);
  });
  it.each([['meta-lister-inventory'], ['../x.service'], ['a/b.service'], ['x.socket'], ['.service'], ['a b.service']])('refuses the unit name %j', (unit) => {
    expect(() => inventoryIgnoreFromEnvironment({ META_LISTER_INVENTORY_UID: '991', META_LISTER_INVENTORY_UNIT: unit })).toThrow(/META_LISTER_INVENTORY_UNIT/);
  });
  it('the guard hands its ignore spec to every scan', async () => {
    expect(await scanWith({ uid: 991, unit: 'meta-lister-inventory.service' })).toEqual(['/profiles/acc_1', { ignoreUnit: { uid: 991, unit: 'meta-lister-inventory.service' } }]);
  });
  it('the unsafe development guard is chosen as before, whatever these variables say', () => {
    const guard = profileGuardFromEnvironment({ META_LISTER_UNSAFE_NO_PROFILE_LOCKS: '1', META_LISTER_INVENTORY_UID: '991' }, { username: 'dev', platform: 'win32' });
    expect(guard.kind).toBe('unsafe-development');
  });
});

describe.runIf(privileged)('kernel profile guard: claim = lock, confirm, reconcile to CLEAR (real kernel, sudo)', () => {
  let locks: ProvisionedLockRoot;
  let dir: string;
  let profile: string;
  beforeAll(() => {
    locks = ProvisionedLockRoot.create();
  });
  afterAll(() => locks.remove());
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dreidas-guard-'));
    profile = join(dir, 'acc_guard1');
    mkdirSync(profile, { mode: 0o700 });
    locks.provision(profile);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const name of readdirSync(locks.path)) sudo('rm', '-f', join(locks.path, name));
  });
  const scripted = (...results: ReconciliationResult[]) => {
    const calls: ReconciliationResult[] = [];
    const find = vi.fn(async () => {
      const result = results.length > 1 ? results.shift()! : results[0]!;
      calls.push(result);
      return { result, processes: [] };
    });
    return { find, calls };
  };

  it('returns a lease only after reconciliation says CLEAR, holding both kernel locks', async () => {
    const { find, calls } = scripted('LOCKED', 'UNCERTAIN', 'CLEAR');
    const guard = new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 20, find });
    const lease = await guard.claim(profile);
    expect(calls).toEqual(['LOCKED', 'UNCERTAIN', 'CLEAR']);
    expect(lease.verify()).toEqual({ ok: true });
    expect(contender(profile)).toBe(73);
    expect(contender(locks.anchorPath(profile))).toBe(73);
    await lease.release();
    expect(contender(profile)).toBe(0);
  });
  it('refuses with PROCESSES_ACTIVE when the profile stays LOCKED, and does not keep the lock', async () => {
    const { find } = scripted('LOCKED');
    const guard = new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 20, reconcileTimeoutMs: 200, find });
    await expect(guard.claim(profile)).rejects.toMatchObject({ reason: 'PROCESSES_ACTIVE' });
    expect(contender(profile)).toBe(0);
  });
  it('refuses with RECONCILIATION_UNCERTAIN when it stays UNCERTAIN or reconciliation itself fails', async () => {
    const uncertain = new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 20, reconcileTimeoutMs: 150, find: scripted('UNCERTAIN').find });
    await expect(uncertain.claim(profile)).rejects.toMatchObject({ reason: 'RECONCILIATION_UNCERTAIN' });
    const failing = new KernelProfileGuard({
      lockRoot: validateLockRoot(locks.path), pollMs: 20, reconcileTimeoutMs: 150,
      find: async () => { throw new Error('EACCES'); },
    });
    await expect(failing.claim(profile)).rejects.toMatchObject({ reason: 'RECONCILIATION_UNCERTAIN' });
    expect(contender(profile)).toBe(0);
  });
  it('refuses a second claim on a held profile (PROFILE_BUSY) and an unprovisioned anchor (LOCK_CONFIG)', async () => {
    const guard = new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 20 });
    const lease = await guard.claim(profile);
    await expect(guard.claim(profile)).rejects.toMatchObject({ reason: 'PROFILE_BUSY' });
    await lease.release();
    const bare = join(dir, 'acc_noanchor');
    mkdirSync(bare);
    await expect(guard.claim(bare)).rejects.toBeInstanceOf(ProfileOwnershipError);
    await expect(guard.claim(bare)).rejects.toMatchObject({ reason: 'LOCK_CONFIG' });
  });
  it('reports a lost lease when the lock helper dies', async () => {
    const guard = new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 20 });
    const lease = await guard.claim(profile);
    const lost = vi.fn();
    lease.onLost(lost);
    process.kill(lease.ownerPid!, 'SIGKILL');
    await vi.waitFor(() => expect(lost).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(lease.verify().ok).toBe(false);
  });
  it('waits for a still-running old browser on the profile and claims only once its whole tree is gone (gate 6 order)', async () => {
    const old = await chromium.launchPersistentContext(profile, { headless: true });
    await (old.pages()[0] ?? (await old.newPage())).goto('data:text/html,old');
    const { result, processes: oldTree } = await findProfileProcesses(profile);
    expect(result).toBe('LOCKED');
    expect(oldTree.length).toBeGreaterThan(1);
    const guard = new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 50, reconcileTimeoutMs: 30_000 });
    let claimed = false;
    let aliveAtClaim: number[] = [];
    const claiming = guard.claim(profile).then((lease) => {
      claimed = true;
      aliveAtClaim = oldTree.filter((p) => liveState(p.pid) === 'alive').map((p) => p.pid);
      return lease;
    });
    await new Promise((r) => setTimeout(r, 1_000));
    expect(claimed, 'claimed while the old browser still ran').toBe(false);
    await old.close();
    const lease = await claiming;
    expect(aliveAtClaim, 'old browser processes alive when the claim was granted').toEqual([]);
    expect(await reconcileProfileWithProcesses(profile)).toBe('CLEAR');
    await lease.release();
  }, 60_000);
  it('after losing its locks, a lease ends only its own remembered browser, never the next owner’s', async () => {
    const guard = new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 50 });
    const lease = await guard.claim(profile);
    await lease.noteBrowserStarted(); // no browser of ours was started
    const lost = new Promise((resolve) => lease.onLost(resolve));
    process.kill(lease.ownerPid!, 'SIGKILL');
    await lost;
    const next = await chromium.launchPersistentContext(profile, { headless: true }); // e.g. another worker now owns it
    await (next.pages()[0] ?? (await next.newPage())).goto('data:text/html,next-owner');
    const theirs = (await findProfileProcesses(profile)).processes;
    expect(theirs.length).toBeGreaterThan(0);
    expect(await lease.waitUntilProfileFree({ timeoutMs: 1_000, killAfterMs: 0 })).toBe(true);
    expect(theirs.filter((p) => liveState(p.pid) === 'gone'), 'the next owner’s browser was killed').toEqual([]);
    await next.close();
  }, 60_000);
  it('while the profile path names another directory, it never ends processes it did not start, though it still holds the locks', async () => {
    const guard = new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 50 });
    const lease = await guard.claim(profile);
    await lease.noteBrowserStarted(); // no browser of ours was started
    renameSync(profile, `${profile}-moved`); // our locked directory moves away...
    mkdirSync(profile, { mode: 0o700 }); // ...and another account's directory takes its path
    expect(lease.verify().ok).toBe(false);
    const other = await chromium.launchPersistentContext(profile, { headless: true });
    await (other.pages()[0] ?? (await other.newPage())).goto('data:text/html,other-account');
    const theirs = (await findProfileProcesses(profile)).processes;
    expect(theirs.length).toBeGreaterThan(0);
    expect(await lease.waitUntilProfileFree({ timeoutMs: 600, killAfterMs: 0 })).toBe(false);
    expect(theirs.filter((p) => liveState(p.pid) === 'gone'), 'another account’s browser was killed').toEqual([]);
    await other.close().catch(() => undefined);
    await lease.release();
  }, 60_000);
  it('waitUntilProfileFree ends a lingering browser tree only after the grace period, matching PID and start time', async () => {
    const guard = new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 50 });
    const lease = await guard.claim(profile);
    const browser = await chromium.launchPersistentContext(profile, { headless: true });
    await (browser.pages()[0] ?? (await browser.newPage())).goto('data:text/html,linger');
    const { processes } = await findProfileProcesses(profile);
    expect(processes.length).toBeGreaterThan(0);
    for (const p of processes) process.kill(p.pid, 'SIGSTOP'); // frozen: cannot exit on its own
    expect(await lease.waitUntilProfileFree({ timeoutMs: 400 })).toBe(false);
    expect(await lease.waitUntilProfileFree({ timeoutMs: 10_000, killAfterMs: 200 })).toBe(true);
    for (const p of processes) expect(liveState(p.pid), `pid ${p.pid}`).toBe('gone');
    await browser.close().catch(() => undefined);
    await lease.release();
  }, 60_000);
});
