import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { validateLockRoot } from '../src/infrastructure/runtime/profile_lock.js';
import { findProfileProcesses, reconcileProfileWithProcesses, type ProfileProcess } from '../src/infrastructure/runtime/process_reconciliation.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { KernelProfileGuard, ProfileOwnershipError } from '../src/worker/profile_guard.js';
import { ProvisionedLockRoot, requirePrivilegedOrSkip, sudo } from './helpers/lock-root.js';

/**
 * Cycle 1 integration on the real kernel: BrowserSupervisor + KernelProfileGuard + a real Chromium, root-provisioned
 * lock root (sudo). Every claim here is about the integrated supervisor, not the helper modules alone.
 */
const privileged = process.platform === 'linux' && requirePrivilegedOrSkip();
const hasChromium = privileged && existsSync(chromium.executablePath());
const contender = (p: string) => spawnSync('flock', ['-n', '-E', '73', p, 'true']).status;

function alive(p: ProfileProcess): boolean {
  try {
    const stat = readFileSync(`/proc/${p.pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    return fields[0] !== 'Z' && fields[0] !== 'X' && fields[19] === p.starttime;
  } catch {
    return false;
  }
}

/** Every live process whose command line carries --user-data-dir=<dir> (Chromium's browser main process). */
function browserMainsOn(dir: string): ProfileProcess[] {
  const found: ProfileProcess[] = [];
  for (const d of readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
    try {
      const cmd = readFileSync(`/proc/${d}/cmdline`, 'utf8');
      if (!cmd.includes(`--user-data-dir=${dir}`)) continue;
      const stat = readFileSync(`/proc/${d}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
      if (fields[0] !== 'Z') found.push({ pid: Number(d), starttime: fields[19]! });
    } catch {
      /* exited */
    }
  }
  return found;
}

/** The lock helper is the child of this process whose command line is the holder script. */
function lockHelpers(): number[] {
  return readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number).filter((pid) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[1]);
      return ppid === process.pid && readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes("process.stdout.write('LOCKED");
    } catch {
      return false;
    }
  });
}

describe.runIf(hasChromium)('integrated BrowserSupervisor on the kernel guard (real Chromium, sudo)', () => {
  let locks: ProvisionedLockRoot;
  let root: string;
  let profiles: string;
  const supervisors: BrowserSupervisor[] = [];
  const children: ChildProcess[] = [];
  const make = (reconcileTimeoutMs = 20_000) => {
    const s = new BrowserSupervisor(profiles, {
      headless: true,
      guard: new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 50, reconcileTimeoutMs }),
      monitorMs: 100,
      closeTimeoutMs: 15_000,
      killAfterMs: 3_000,
    });
    supervisors.push(s);
    return s;
  };
  const provisioned = (id: string) => {
    const dir = path.join(profiles, id);
    mkdirSync(dir, { mode: 0o700 });
    locks.provision(dir);
    return dir;
  };

  beforeAll(() => {
    locks = ProvisionedLockRoot.create();
  });
  afterAll(() => locks.remove());
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'meta-lister-kernel-supervisor-'));
    profiles = path.join(root, 'profiles');
    mkdirSync(profiles);
  });
  afterEach(async () => {
    for (const c of children.splice(0)) c.kill('SIGKILL');
    await Promise.all(supervisors.splice(0).map((s) => s.closeAll()));
    for (const name of readdirSync(locks.path)) sudo('rm', '-f', path.join(locks.path, name));
    rmSync(root, { recursive: true, force: true });
  });

  it('holds both kernel locks for the whole browser life and releases them only after its processes are gone', async () => {
    const dir = provisioned('acc_life');
    const s = make();
    const page = await s.page('acc_life');
    await page.goto('data:text/html,alive');
    const tree = (await findProfileProcesses(dir)).processes;
    expect(tree.length).toBeGreaterThan(1);
    expect(contender(dir)).toBe(73);
    expect(contender(locks.anchorPath(dir))).toBe(73);
    expect(() => s.assertOwnership('acc_life')).not.toThrow();
    await s.close('acc_life');
    expect(tree.filter(alive), 'browser processes alive after close').toEqual([]);
    expect(await reconcileProfileWithProcesses(dir)).toBe('CLEAR');
    expect(contender(dir)).toBe(0);
    expect(contender(locks.anchorPath(dir))).toBe(0);
  }, 60_000);

  it('never lets a second supervisor (another worker) own or launch on a profile that is in use', async () => {
    const dir = provisioned('acc_two');
    const a = make();
    const b = make(1_000);
    await (await a.page('acc_two')).goto('data:text/html,a');
    const before = (await findProfileProcesses(dir)).processes;
    await expect(b.page('acc_two')).rejects.toMatchObject({ reason: 'PROFILE_BUSY' });
    const after = (await findProfileProcesses(dir)).processes;
    expect(after.map((p) => p.pid).sort()).toEqual(before.map((p) => p.pid).sort()); // no new browser appeared
    await a.close('acc_two');
    await (await b.page('acc_two')).goto('data:text/html,b');
    expect(b.state('acc_two')).toBe('RUNNING');
  }, 60_000);

  it('fences the account when the lock helper dies: no new operation, browser closed, then a fresh claim works', async () => {
    const dir = provisioned('acc_helper');
    const s = make();
    await (await s.page('acc_helper')).goto('data:text/html,helper');
    const tree = (await findProfileProcesses(dir)).processes;
    const helpers = lockHelpers();
    expect(helpers).toHaveLength(1);
    process.kill(helpers[0]!, 'SIGKILL');
    await vi.waitFor(() => expect(() => s.assertOwnership('acc_helper')).toThrow(ProfileOwnershipError), { timeout: 3_000 });
    // From now on a page() is either refused (the fence is still closing the browser) or, once the old tree is gone,
    // a fresh and fully checked claim. Never a reuse of the lost lease, never a browser next to the old tree.
    let page: Awaited<ReturnType<BrowserSupervisor['page']>> | undefined;
    const refusals = new Set<string>();
    const deadline = Date.now() + 20_000;
    while (!page && Date.now() < deadline) {
      try {
        page = await s.page('acc_helper');
      } catch (err) {
        if (!(err instanceof ProfileOwnershipError)) throw err;
        refusals.add(err.reason);
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    expect(page, 'no fresh claim within 20 s').toBeDefined();
    expect([...refusals].filter((r) => r !== 'OWNERSHIP_LOST' && r !== 'PROFILE_BUSY')).toEqual([]);
    expect(tree.filter(alive), 'old browser processes alive next to the new browser').toEqual([]);
    expect(lockHelpers()).toHaveLength(1); // a new helper: the lost one is not reused
    expect(contender(dir)).toBe(73);
  }, 60_000);

  it('fences on a renamed-and-recreated live profile and releases only once the old browser tree is gone', async () => {
    const dir = provisioned('acc_moved');
    const s = make();
    await (await s.page('acc_moved')).goto('data:text/html,moved');
    const tree = (await findProfileProcesses(dir)).processes;
    renameSync(dir, `${dir}-away`);
    mkdirSync(dir, { mode: 0o700 });
    await vi.waitFor(() => expect(() => s.assertOwnership('acc_moved')).toThrow(/OWNERSHIP_LOST/), { timeout: 3_000 });
    // Sample until the anchor lock is free; at that moment no process of the old browser may be alive.
    let aliveAtRelease: ProfileProcess[] | null = null;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (contender(locks.anchorPath(dir)) === 0) {
        aliveAtRelease = tree.filter(alive);
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(aliveAtRelease, 'the anchor was never released').not.toBeNull();
    expect(aliveAtRelease).toEqual([]);
  }, 60_000);

  for (const frozen of [false, true]) {
    it(`after a worker SIGKILL the successor launches only once the old browser tree is gone (${frozen ? 'old tree frozen' : 'old tree exits'})`, async () => {
      const dir = provisioned('acc_crash');
      const child = spawn(process.execPath, ['--import', 'tsx', path.resolve('test/fixtures/supervisor-worker.mjs'), profiles, 'acc_crash', locks.path], {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
      const ready = await new Promise<{ browser: ProfileProcess[] }>((resolve, reject) => {
        let out = '';
        child.stdout!.on('data', (c: Buffer) => {
          out += c.toString();
          const line = out.split('\n').find((l) => l.startsWith('{'));
          if (line) resolve(JSON.parse(line));
        });
        child.once('exit', (code) => reject(new Error(`stand-in worker exited early (${code})`)));
      });
      const oldTree = ready.browser;
      expect(oldTree.length).toBeGreaterThan(1);
      if (frozen) for (const p of oldTree) process.kill(p.pid, 'SIGSTOP');
      child.kill('SIGKILL'); // the worker crashes; its lock helper dies with it, its browser may live on

      const successor = make(frozen ? 2_000 : 30_000);
      let overlap = 0;
      let sampling = true;
      const sampler = (async () => {
        while (sampling) {
          // Independent oracle (not the reconciliation under test): raw /proc command lines naming this profile.
          const now = browserMainsOn(dir);
          const oldAlive = oldTree.filter(alive).length;
          const fresh = now.filter((p) => !oldTree.some((o) => o.pid === p.pid && o.starttime === p.starttime));
          if (oldAlive > 0 && fresh.length > 0) overlap++;
          await new Promise((r) => setTimeout(r, 25));
        }
      })();
      // The dead worker's lock helper exits on stdin EOF a moment after the crash; until then the lock is busy, and a
      // restarted worker simply tries again (its next job claim). Anything other than PROFILE_BUSY is returned.
      const attempt = async () => {
        for (;;) {
          try {
            return await successor.page('acc_crash');
          } catch (err) {
            if (!(err instanceof ProfileOwnershipError && err.reason === 'PROFILE_BUSY')) throw err;
            await new Promise((r) => setTimeout(r, 25));
          }
        }
      };
      try {
        if (frozen) {
          await expect(attempt()).rejects.toMatchObject({ reason: 'PROCESSES_ACTIVE' });
          expect(oldTree.filter(alive).length, 'the frozen old tree must still be there').toBeGreaterThan(0);
          expect(successor.state('acc_crash')).toBe('STOPPED');
          for (const p of oldTree) {
            try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ }
          }
        }
        const page = await attempt();
        await page.goto('data:text/html,successor');
        expect(oldTree.filter(alive)).toEqual([]);
        expect(lstatSync(dir).isDirectory()).toBe(true);
      } finally {
        sampling = false;
        await sampler;
        for (const p of oldTree.filter(alive)) {
          try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ }
        }
      }
      expect(overlap, 'samples with the old tree alive AND a new browser on the profile').toBe(0);
    }, 90_000);
  }
});
