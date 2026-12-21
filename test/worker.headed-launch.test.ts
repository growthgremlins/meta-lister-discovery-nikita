import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import type { BrowserIdentityReport } from '../src/infrastructure/runtime/browser_identity.js';
import { validateLockRoot } from '../src/infrastructure/runtime/profile_lock.js';
import { XvfbDisplayProvider } from '../src/infrastructure/runtime/xvfb_provider.js';
import { createLogger } from '../src/shared/log.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { KernelProfileGuard } from '../src/worker/profile_guard.js';
import { assertFencedAfterXvfbKill, cmdlineTokens, headedDescribe, launchProof } from './helpers/headed.js';
import { ProvisionedLockRoot, requirePrivilegedOrSkip, sudo } from './helpers/lock-root.js';
import { descendants, isAlive } from './helpers/proc-tree.js';

headedDescribe('headed launch proof (real Xvfb + pinned Chromium, no extension)', () => {
  let locks: ProvisionedLockRoot;
  let root: string;
  let profiles: string;
  let runtimeDir: string;
  let display: XvfbDisplayProvider;
  let reports: BrowserIdentityReport[];
  const supervisors: BrowserSupervisor[] = [];

  const make = (provider: XvfbDisplayProvider = display) => {
    const s = new BrowserSupervisor(profiles, {
      headless: false,
      mode: 'headed',
      display: provider,
      guard: new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 50, reconcileTimeoutMs: 5_000 }),
      monitorMs: 100,
      logger: createLogger({}, (l) => process.stderr.write(l)),
      closeTimeoutMs: 15_000,
      killAfterMs: 3_000,
      onIdentity: (r) => reports.push(r),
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
  const xauthDirs = () => (existsSync(path.join(runtimeDir, 'x11')) ? readdirSync(path.join(runtimeDir, 'x11')) : []);
  /**
   * Browser main pids for a profile. Two independent routes, unioned: the cmdline text (robust to a retitled,
   * space-joined or NUL-separated form) and Chromium's own SingletonLock pid (robust to a truncated title).
   * A process with a --type= token never counts.
   */
  const browserMains = (dir: string) => {
    const found = new Set<string>();
    const cmdOf = (d: string): string | null => {
      try {
        return readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0').join(' ');
      } catch {
        return null;
      }
    };
    for (const d of readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
      const cmd = cmdOf(d);
      if (cmd !== null && cmd.includes(`--user-data-dir=${dir}`) && !/(^| )--type=/.test(cmd)) found.add(d);
    }
    try {
      const m = /-(\d+)$/.exec(readlinkSync(path.join(dir, 'SingletonLock')));
      const cmd = m ? cmdOf(m[1]!) : null;
      if (m && cmd !== null && !/(^| )--type=/.test(cmd)) found.add(m[1]!);
    } catch {
      // no lock yet
    }
    return [...found];
  };

  beforeAll(() => {
    // headedDescribe only runs this body when headed tests are required and possible: never skip silently here.
    if (!requirePrivilegedOrSkip()) throw new Error('headed launch tests need passwordless sudo for the kernel lock root');
    if (!existsSync(chromium.executablePath())) throw new Error(`pinned Chromium missing at ${chromium.executablePath()}`);
    locks = ProvisionedLockRoot.create();
  });
  afterAll(() => locks?.remove());
  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'headed-launch-'));
    profiles = path.join(root, 'profiles');
    runtimeDir = path.join(root, 'run');
    mkdirSync(profiles);
    mkdirSync(runtimeDir, { mode: 0o700 });
    reports = [];
    display = new XvfbDisplayProvider({ runtimeDir });
    await display.reconcileOrphans();
  });
  afterEach(async () => {
    await Promise.all(supervisors.splice(0).map((s) => s.closeAll()));
    for (const name of readdirSync(locks.path)) sudo('rm', '-f', path.join(locks.path, name));
    rmSync(root, { recursive: true, force: true });
  });

  it('passes launch proof items 1-5 and reports the identity', async () => {
    provisioned('acc_proof');
    const s = make();
    const page = await s.page('acc_proof');
    await page.goto('data:text/html,headed');
    expect(reports, 'onIdentity must have fired').toHaveLength(1);
    const rep = reports[0]!;
    expect(rep.browser_pid, 'no browser pid in the identity report').toBeTruthy();
    expect(rep).toMatchObject({ mode: 'headed', headless: false, account_id: 'acc_proof' });
    const lease = display.active().find((x) => x.accountId === 'acc_proof');
    expect(lease, 'a display must be leased once the browser launched').toBeDefined();
    expect(lease?.display).toBe(rep.display);
    expect(lease?.serverPid).toBe(rep.xvfb_pid);
    const rawCmdline = readFileSync(`/proc/${rep.browser_pid}/cmdline`, 'utf8');
    // Evidence lines for the G10 rerun (review E1): which identity rule matched, then the item 3 socket counts.
    // The identity line is written before launchProof, so a failure at items 1-4 still records it.
    // Counts and enums only: no paths, argv or environ contents. process.stdout.write reaches the run log directly.
    process.stdout.write(
      `R1 EVIDENCE: browser_match=${rep.browser_match} cmdline_fields=${rawCmdline.split('\0').filter(Boolean).length}\n`,
    );
    const { exe, display: x11 } = await launchProof({
      pid: rep.browser_pid,
      lease: { display: rep.display!, serverPid: rep.xvfb_pid!, env: () => ({ DISPLAY: rep.display!, XAUTHORITY: rep.xauthority_path! }) },
      verify: async () => ({ ok: true }),
    });
    process.stdout.write(
      `R1 EVIDENCE: x11_mine=${x11.x11_mine} server_owned=${String(x11.server_owned)} x11_other=${x11.x11_other} environ=${x11.environ}\n`,
    );
    expect(exe).not.toMatch(/headless[_-]shell/);
    expect(descendants(process.pid)).toContain(rep.browser_pid!);
    const argv = cmdlineTokens(rawCmdline);
    expect(argv.some((a) => a.startsWith('--headless'))).toBe(false);
    expect(argv.some((a) => a.startsWith('--remote-debugging-port'))).toBe(false);
    // Shape-agnostic: the G10 retitle gives one joined field (W2c 2026-11-16).
    expect(rep.argv_redacted.flatMap((f) => f.split(' '))).toContain('--user-data-dir=<profile:acc_proof>');
    expect(JSON.stringify(rep)).not.toContain(profiles);
    expect(rep.process_tree.length).toBeGreaterThan(1);
  }, 90_000);

  it('killing Xvfb fences the browser within the monitor interval', async () => {
    provisioned('acc_xkill');
    const s = make();
    await (await s.page('acc_xkill')).goto('data:text/html,x');
    const xvfb = display.active().find((x) => x.accountId === 'acc_xkill');
    expect(xvfb, 'no display lease: nothing launched').toBeDefined();
    const browserPid = reports[0]?.browser_pid;
    expect(browserPid, 'no browser launched').toBeTruthy();
    expect(isAlive(browserPid!)).toBe(true);
    await assertFencedAfterXvfbKill({ serverPid: xvfb!.serverPid }, () => s.isFenced('acc_xkill'), 100);
    const deadline = Date.now() + 20_000;
    while (isAlive(browserPid!) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(isAlive(browserPid!), 'browser survived the fence').toBe(false);
  }, 90_000);

  it('close releases the display: Xvfb gone, auth dir removed', async () => {
    provisioned('acc_close');
    const s = make();
    await (await s.page('acc_close')).goto('data:text/html,c');
    const xvfb = display.active().find((x) => x.accountId === 'acc_close');
    expect(xvfb, 'no display lease: nothing launched').toBeDefined();
    expect(isAlive(xvfb!.serverPid)).toBe(true);
    expect(xauthDirs().length).toBeGreaterThan(0);
    await s.close('acc_close');
    expect(isAlive(xvfb!.serverPid), 'Xvfb still alive after close').toBe(false);
    expect(xauthDirs()).toEqual([]);
    expect(display.active()).toEqual([]);
  }, 90_000);

  it('refuses a second open for the same account while one is live: no second chrome, no second Xvfb', async () => {
    const dir = provisioned('acc_dup');
    const a = make();
    const other = new XvfbDisplayProvider({ runtimeDir });
    const b = make(other);
    await (await a.page('acc_dup')).goto('data:text/html,a');
    expect(reports[0]?.browser_pid, 'no browser launched').toBeTruthy();
    expect(browserMains(dir)).toHaveLength(1);
    await expect(b.page('acc_dup')).rejects.toMatchObject({ reason: 'PROFILE_BUSY' });
    expect(browserMains(dir)).toHaveLength(1);
    expect(other.active()).toEqual([]);
    expect(reports).toHaveLength(1);
    await a.page('acc_dup'); // the same supervisor reuses its live browser
    expect(browserMains(dir)).toHaveLength(1);
  }, 90_000);
});
