import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  acquireProfileLock,
  isProfileLocked,
  openRegularFileNonBlocking,
  ProfileLockError,
  validateLockRoot,
} from '../../../src/infrastructure/runtime/profile_lock.js';
import { anchorFileName, ProvisionedLockRoot, requirePrivilegedOrSkip, sudo } from '../../helpers/lock-root.js';

const onLinux = process.platform === 'linux';
const privileged = onLinux && requirePrivilegedOrSkip();
const MODULE = pathToFileURL(resolve('src/infrastructure/runtime/profile_lock.ts')).href;

function contender(path: string, env: NodeJS.ProcessEnv = process.env): number | null {
  return spawnSync('flock', ['-n', '-E', '73', path, 'true'], { env }).status;
}

/** Runs `body` in a separate Node process so a blocking open cannot freeze the test runner itself. */
function inChild(dir: string, body: string, timeoutMs = 8_000): { hung: boolean; out: Record<string, unknown> | null; stderr: string } {
  const script = join(dir, `child-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  writeFileSync(script, `const m = await import(${JSON.stringify(MODULE)});\n${body}\n`);
  const run = spawnSync(process.execPath, ['--import', 'tsx', script], { cwd: process.cwd(), encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL' });
  const hung = run.signal === 'SIGKILL';
  const line = run.stdout.trim().split('\n').filter(Boolean).pop();
  return { hung, out: line ? (JSON.parse(line) as Record<string, unknown>) : null, stderr: run.stderr };
}

describe.runIf(onLinux)('lock-root configuration (no privileges needed)', () => {
  let dir: string;
  let profile: string;
  const saved = process.env['DREIDAS_LOCK_ROOT'];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dreidas-lockcfg-'));
    profile = join(dir, 'profiles', 'acct');
    mkdirSync(profile, { recursive: true });
    delete process.env['DREIDAS_LOCK_ROOT'];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env['DREIDAS_LOCK_ROOT'];
    else process.env['DREIDAS_LOCK_ROOT'] = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses to acquire without an explicitly configured lock root and creates no fallback anchor directory', async () => {
    await expect(acquireProfileLock(profile)).rejects.toMatchObject({ code: 'ELOCK_CONFIG' });
    expect(existsSync(join(dir, 'profiles', '.dreidas-profile-locks'))).toBe(false);
    expect(readdirSync(join(dir, 'profiles'))).toEqual(['acct']);
    expect(() => validateLockRoot(undefined)).toThrow(ProfileLockError);
  });
  it('refuses a relative lock root', async () => {
    await expect(acquireProfileLock(profile, { anchorRoot: 'locks' })).rejects.toMatchObject({ code: 'ELOCK_CONFIG' });
  });
  it('refuses a lock root owned by the worker user (it could rename or replace it)', async () => {
    const own = join(dir, 'own-locks');
    mkdirSync(own, { mode: 0o700 });
    expect(() => validateLockRoot(own)).toThrow(/owned by uid/);
    await expect(acquireProfileLock(profile, { anchorRoot: own })).rejects.toMatchObject({ code: 'ELOCK_CONFIG' });
    expect(readdirSync(own)).toEqual([]);
  });
  it('opens a FIFO without blocking and refuses it as a non-regular file', () => {
    const fifo = join(dir, 'pipe.lock');
    expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
    const child = inChild(dir, `
      const t0 = Date.now();
      try { m.openRegularFileNonBlocking(${JSON.stringify(fifo)}); console.log(JSON.stringify({ opened: true })); }
      catch (e) { console.log(JSON.stringify({ opened: false, message: String(e.message), elapsed: Date.now() - t0 })); }`);
    expect(child.hung, child.stderr).toBe(false);
    expect(child.out).toMatchObject({ opened: false });
    expect(String(child.out?.['message'])).toMatch(/not a regular file/);
    expect(Number(child.out?.['elapsed'])).toBeLessThan(1_000);
  });
  it('refuses a symlink, a directory and a missing path in openRegularFileNonBlocking', () => {
    const target = join(dir, 'target');
    writeFileSync(target, '');
    symlinkSync(target, join(dir, 'link'));
    expect(() => openRegularFileNonBlocking(join(dir, 'link'))).toThrow();
    expect(() => openRegularFileNonBlocking(dir)).toThrow(/not a regular file/);
    expect(() => openRegularFileNonBlocking(join(dir, 'missing'))).toThrow(/ENOENT/);
  });
});

describe.runIf(privileged)('lock-root configuration with root-owned directories (sudo)', () => {
  let dir: string;
  let profile: string;
  let good: ProvisionedLockRoot;
  beforeAll(() => {
    good = ProvisionedLockRoot.create();
  });
  afterAll(() => good.remove());
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dreidas-lockcfg-root-'));
    profile = join(dir, 'acct');
    mkdirSync(profile);
  });
  afterEach(() => {
    sudo('rm', '-rf', '--one-file-system', dir);
  });

  it('accepts a root-owned 0755 root whose every ancestor is root-owned and not group/other-writable', () => {
    const root = validateLockRoot(good.path);
    expect(root.path).toBe(good.path);
    expect(typeof root.ino).toBe('bigint');
  });
  it('refuses a root-owned root inside a worker-writable directory (G10 V3 gate 5, finding 2)', async () => {
    const inside = join(dir, 'locks-inside');
    sudo('install', '-d', '-o', 'root', '-g', 'root', '-m', '0755', inside);
    sudo('install', '-m', '0644', '-o', 'root', '-g', 'root', '/dev/null', join(inside, anchorFileName(profile)));
    expect(() => validateLockRoot(inside)).toThrow(/owned by uid/);
    await expect(acquireProfileLock(profile, { anchorRoot: inside })).rejects.toMatchObject({ code: 'ELOCK_CONFIG' });
  });
  it('refuses a root-owned root below a world-writable sticky directory such as /tmp', () => {
    // The literal /tmp, not tmpdir(): test/setup/temp-cleanup.ts points TMPDIR at this run's private, runner-owned
    // /tmp/mlp-run-* folder (#19), where validateLockRoot refuses for the owner before it reaches the mode check.
    const sticky = '/tmp';
    expect(statSync(sticky).mode & 0o1002, `${sticky} must be sticky and world-writable for this case`).toBe(0o1002);
    const underTmp = join(sticky, `dreidas-locktest-tmp-${process.pid}`);
    sudo('install', '-d', '-o', 'root', '-g', 'root', '-m', '0755', underTmp);
    try {
      expect(() => validateLockRoot(underTmp)).toThrow(/writable by group or other/);
    } finally {
      sudo('rm', '-rf', underTmp);
    }
  });
  it('refuses a root-owned root that is group- or other-writable', () => {
    const loose = `${good.path}-loose`;
    sudo('install', '-d', '-o', 'root', '-g', 'root', '-m', '0775', loose);
    try {
      expect(() => validateLockRoot(loose)).toThrow(/writable by group or other/);
    } finally {
      sudo('rm', '-rf', loose);
    }
  });
  it('refuses a lock root reached through a symlink', () => {
    const link = join(dir, 'locks-link');
    symlinkSync(good.path, link);
    expect(() => validateLockRoot(link)).toThrow(/symlink/);
  });
  it('refuses a missing anchor and never creates one', async () => {
    await expect(acquireProfileLock(profile, { anchorRoot: good.path })).rejects.toMatchObject({ code: 'ELOCK_CONFIG' });
    expect(existsSync(good.anchorPath(profile))).toBe(false);
  });
  it('refuses a FIFO anchor quickly without freezing the event loop (G10 V3 L13b)', () => {
    sudo('mkfifo', '-m', '0644', good.anchorPath(profile));
    try {
      const child = inChild(dir, `
        let ticks = 0; const timer = setInterval(() => ticks++, 5);
        const t0 = Date.now();
        try { const h = await m.acquireProfileLock(${JSON.stringify(profile)}, { anchorRoot: ${JSON.stringify(good.path)}, timeoutMs: 3000 }); await h.release(); console.log(JSON.stringify({ result: 'ACQUIRED' })); }
        catch (e) { await new Promise((r) => setTimeout(r, 50)); console.log(JSON.stringify({ result: 'REFUSED', code: e.code, elapsed: Date.now() - t0, ticks })); }
        clearInterval(timer);`);
      expect(child.hung, `the acquisition hung: ${child.stderr}`).toBe(false);
      expect(child.out).toMatchObject({ result: 'REFUSED', code: 'ELOCK_CONFIG' });
      expect(Number(child.out?.['elapsed'])).toBeLessThan(1_500);
      expect(Number(child.out?.['ticks'])).toBeGreaterThan(0);
    } finally {
      sudo('rm', '-f', good.anchorPath(profile));
    }
  });
  it('refuses a profile path that is a FIFO without opening it', () => {
    const fifoProfile = join(dir, 'fifo-profile');
    expect(spawnSync('mkfifo', [fifoProfile]).status).toBe(0);
    good.provision(fifoProfile);
    const child = inChild(dir, `
      try { await m.acquireProfileLock(${JSON.stringify(fifoProfile)}, { anchorRoot: ${JSON.stringify(good.path)} }); console.log(JSON.stringify({ result: 'ACQUIRED' })); }
      catch (e) { console.log(JSON.stringify({ result: 'REFUSED', code: e.code })); }`);
    expect(child.hung).toBe(false);
    expect(child.out).toMatchObject({ result: 'REFUSED' });
    sudo('rm', '-f', good.anchorPath(fifoProfile));
  });
  it('refuses anchors that are directories, symlinks, worker-owned or group-writable', async () => {
    const anchor = good.anchorPath(profile);
    const cases: Array<[string, () => void]> = [
      ['directory', () => sudo('install', '-d', '-o', 'root', '-g', 'root', '-m', '0755', anchor)],
      ['symlink', () => sudo('ln', '-s', '/etc/hostname', anchor)],
      ['worker-owned', () => sudo('install', '-m', '0644', '-o', String(process.getuid!()), '/dev/null', anchor)],
      ['group-writable', () => sudo('install', '-m', '0664', '-o', 'root', '-g', 'root', '/dev/null', anchor)],
    ];
    for (const [name, make] of cases) {
      make();
      try {
        await expect(acquireProfileLock(profile, { anchorRoot: good.path }), name).rejects.toMatchObject({ code: 'ELOCK_CONFIG' });
      } finally {
        sudo('rm', '-rf', anchor);
      }
    }
  });
  it('refuses a non-canonical (symlinked) profile path even when that spelling has an anchor', async () => {
    const alias = join(dir, 'alias');
    symlinkSync(profile, alias);
    good.provision(profile, alias);
    await expect(acquireProfileLock(alias, { anchorRoot: good.path })).rejects.toMatchObject({ code: 'ELOCK_CONFIG' });
    const owner = await acquireProfileLock(profile, { anchorRoot: good.path });
    await owner.release();
    sudo('rm', '-f', good.anchorPath(profile), good.anchorPath(alias));
  });
  it('reads DREIDAS_LOCK_ROOT when no option is given', async () => {
    good.provision(profile);
    const saved = process.env['DREIDAS_LOCK_ROOT'];
    process.env['DREIDAS_LOCK_ROOT'] = good.path;
    try {
      const owner = await acquireProfileLock(profile);
      await owner.release();
    } finally {
      if (saved === undefined) delete process.env['DREIDAS_LOCK_ROOT'];
      else process.env['DREIDAS_LOCK_ROOT'] = saved;
      sudo('rm', '-f', good.anchorPath(profile));
    }
  });
});

describe.runIf(privileged)('Linux profile ownership with a root-provisioned lock root (real kernel)', () => {
  let locks: ProvisionedLockRoot;
  let root: string;
  let profile: string;
  beforeAll(() => {
    locks = ProvisionedLockRoot.create();
  });
  afterAll(() => locks.remove());
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'dreidas-lock-fixture-'));
    profile = join(root, 'employee');
    mkdirSync(profile);
    locks.provision(profile, join(root, 'employee-renamed'), join(root, 'employee-moved'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    for (const name of readdirSync(locks.path)) sudo('rm', '-f', join(locks.path, name));
  });
  const acquire = (path: string, timeoutMs?: number) => acquireProfileLock(path, { anchorRoot: locks.path, timeoutMs });

  it('locks the directory inode and the root-owned anchor against independent flock processes', async () => {
    const owner = await acquire(profile);
    expect(owner.isReleased).toBe(false);
    expect(contender(profile)).toBe(73);
    expect(contender(locks.anchorPath(profile))).toBe(73);
    await owner.release();
    expect(owner.isReleased).toBe(true);
    expect(contender(profile)).toBe(0);
    expect(contender(locks.anchorPath(profile))).toBe(0);
  });
  it('rejects contention and allows acquisition after confirmed release', async () => {
    const owner = await acquire(profile);
    await expect(acquire(profile)).rejects.toMatchObject({ code: 'ELOCK_CONTENTION' });
    await owner.release();
    const successor = await acquire(profile);
    await successor.release();
  });
  it('treats a path with .. as the same canonical profile', async () => {
    const owner = await acquire(profile);
    await expect(acquire(join(root, 'employee', '..', 'employee'))).rejects.toMatchObject({ code: 'ELOCK_CONTENTION' });
    await owner.release();
  });
  it('is unaffected by another caller TMPDIR and /tmp namespace', async () => {
    const owner = await acquire(profile);
    expect(contender(profile, { ...process.env, TMPDIR: join(root, 'different-tmp') })).toBe(73);
    await owner.release();
  });
  it('survives profile directory rename without a second lock inode', async () => {
    const owner = await acquire(profile);
    const renamed = join(root, 'employee-renamed');
    renameSync(profile, renamed);
    await expect(acquire(renamed)).rejects.toMatchObject({ code: 'ELOCK_CONTENTION' });
    await owner.release();
  });
  it('invalidates ownership and reports loss when the helper is unexpectedly killed', async () => {
    const owner = await acquire(profile);
    const lost = vi.fn();
    owner.onLost(lost);
    expect(owner.verifyOwnership()).toEqual({ ok: true });
    process.kill(owner.ownerPid, 'SIGKILL');
    await vi.waitFor(() => expect(owner.isReleased).toBe(true), { timeout: 3000 });
    expect(lost).toHaveBeenCalledTimes(1);
    expect(owner.verifyOwnership().ok).toBe(false);
    await expect(owner.release()).rejects.toMatchObject({ code: 'ELOCK_RELEASED' });
    const successor = await acquire(profile);
    await successor.release();
  });
  it('confirms ownership through the holder file descriptors and /proc/locks, and notices a replaced profile', async () => {
    const owner = await acquire(profile);
    expect(owner.verifyOwnership()).toEqual({ ok: true });
    renameSync(profile, join(root, 'employee-moved'));
    mkdirSync(profile);
    const check = owner.verifyOwnership();
    expect(check.ok).toBe(false);
    expect(check.ok === false && check.reason).toMatch(/profile directory/);
    await owner.release();
  });
  it('does not retain a hidden lock after acquisition timeout', async () => {
    await expect(acquire(profile, 1)).rejects.toMatchObject({ code: 'ELOCK_TIMEOUT' });
    expect(contender(profile)).toBe(0);
    expect(contender(locks.anchorPath(profile))).toBe(0);
  });
  it('status probes do not create profiles and never contend with acquisitions', async () => {
    const opts = { anchorRoot: locks.path };
    expect(await isProfileLocked(profile, opts)).toBe(false);
    const owner = await acquire(profile);
    expect(await isProfileLocked(profile, opts)).toBe(true);
    await owner.release();
    expect(await isProfileLocked(profile, opts)).toBe(false);
    for (let i = 0; i < 12; i++) {
      expect(await isProfileLocked(profile, opts)).toBe(false);
      const next = await acquire(profile);
      await next.release();
    }
    const missing = join(root, 'not-created');
    expect(await isProfileLocked(missing, opts)).toBe(true);
    expect(existsSync(missing)).toBe(false);
    expect(contender(profile)).toBe(0);
  });
  it('refuses a new owner on the ORIGINAL path after a live profile was renamed and recreated', async () => {
    const owner = await acquire(profile);
    const moved = join(root, 'employee-moved');
    renameSync(profile, moved);
    mkdirSync(profile);
    await expect(acquire(profile)).rejects.toMatchObject({ code: 'ELOCK_CONTENTION' });
    await expect(acquire(moved)).rejects.toMatchObject({ code: 'ELOCK_CONTENTION' });
    await owner.release();
    const successor = await acquire(profile);
    await successor.release();
  });
  it('refuses deleted/recreated profiles while the root-owned anchor is held', async () => {
    const owner = await acquire(profile);
    rmSync(profile, { recursive: true, force: true });
    await expect(acquire(profile)).rejects.toMatchObject({ code: 'ELOCK_FAILURE' });
    mkdirSync(profile);
    await expect(acquire(profile)).rejects.toMatchObject({ code: 'ELOCK_CONTENTION' });
    await owner.release();
  });
  it('refuses a second owner after the parent directory is renamed and recreated (G10 V3 L9 default-root failure)', async () => {
    const profiles = join(root, 'profiles');
    const acct = join(profiles, 'acct');
    mkdirSync(acct, { recursive: true });
    locks.provision(acct);
    const owner = await acquire(acct);
    renameSync(profiles, join(root, 'profiles.old'));
    mkdirSync(acct, { recursive: true });
    await expect(acquire(acct)).rejects.toMatchObject({ code: 'ELOCK_CONTENTION' });
    await owner.release();
  });
  it('the worker user cannot delete, rename or replace a root-owned anchor', async () => {
    const owner = await acquire(profile);
    const anchor = locks.anchorPath(profile);
    expect(() => unlinkSync(anchor)).toThrow(/EACCES|EPERM/);
    expect(() => renameSync(anchor, `${anchor}.moved`)).toThrow(/EACCES|EPERM/);
    expect(() => writeFileSync(join(locks.path, 'new.lock'), '')).toThrow(/EACCES|EPERM/);
    await owner.release();
  });
  it('never creates a regular file at a missing profile pathname', async () => {
    rmSync(profile, { recursive: true, force: true });
    await expect(acquire(profile)).rejects.toMatchObject({ code: 'ELOCK_FAILURE' });
    expect(existsSync(profile)).toBe(false);
  });
  it('rejects repeated release', async () => {
    const owner = await acquire(profile);
    await owner.release();
    await expect(owner.release()).rejects.toBeInstanceOf(ProfileLockError);
  });
  it('acquires and confirms ownership inside a private PID namespace (container-style worker)', () => {
    const script = join(root, 'pidns-child.mjs');
    writeFileSync(script, `const m = await import(${JSON.stringify(MODULE)});
      try { const h = await m.acquireProfileLock(${JSON.stringify(profile)}, { anchorRoot: ${JSON.stringify(locks.path)} });
        const check = h.verifyOwnership(); await h.release(); console.log(JSON.stringify({ result: 'ACQUIRED', check, pid: process.pid })); }
      catch (e) { console.log(JSON.stringify({ result: 'REFUSED', message: String(e.message) })); }`);
    const run = spawnSync('sudo', ['-n', 'unshare', '--pid', '--fork', '--mount-proc', '--', 'setpriv', `--reuid=${process.getuid!()}`, `--regid=${process.getgid!()}`, '--init-groups', '--',
      'env', `PATH=${process.env['PATH']}`, process.execPath, '--import', 'tsx', script], { cwd: process.cwd(), encoding: 'utf8', timeout: 30_000 });
    const out = JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}') as Record<string, unknown>;
    expect(out, run.stderr).toMatchObject({ result: 'ACQUIRED', check: { ok: true } });
    expect(Number(out['pid'])).toBeLessThan(10); // really inside a fresh PID namespace
  });
});
