import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { DisplayLease } from '../src/infrastructure/runtime/display.js';
import { validateLockRoot } from '../src/infrastructure/runtime/profile_lock.js';
import { crossAuthCheck, XvfbDisplayProvider } from '../src/infrastructure/runtime/xvfb_provider.js';
import { createLogger } from '../src/shared/log.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { KernelProfileGuard } from '../src/worker/profile_guard.js';
import { headedDescribe } from './helpers/headed.js';
import { addSecondAccount, assertHeadedBrowser, ownerRecords, startHeadedWorker } from './helpers/headed-worker.js';
import { ProvisionedLockRoot, requirePrivilegedOrSkip } from './helpers/lock-root.js';
import { isAlive } from './helpers/proc-tree.js';
import { sleep, Stack } from './helpers/stack.js';

/**
 * F14: two accounts, headed, against TestMarket (the owned test app; says nothing about Facebook Marketplace).
 * Part 1 runs the provider and supervisor in this process so the cookie cross-check can use the provider's test seam
 * (the cookie never leaves the provider). Part 2 runs the real worker process headed and restarts it while TestMarket
 * stays up.
 */
class RecordingProvider extends XvfbDisplayProvider {
  readonly seen: DisplayLease[] = [];
  override async acquire(accountId: string, signal?: AbortSignal): Promise<DisplayLease> {
    const lease = await super.acquire(accountId, signal);
    this.seen.push(lease);
    return lease;
  }
}

headedDescribe('F14 two headed accounts (real Xvfb + pinned Chromium + TestMarket)', () => {
  let locks: ProvisionedLockRoot;
  let stack: Stack;
  let runtimeDir: string;
  let second: { accountId: string; profile: string };
  const results: Record<string, unknown> = {};
  const SELLER_B = { username: 'bea.seller', password: 'e2e-bea-password-1' };

  beforeAll(async () => {
    if (!requirePrivilegedOrSkip()) throw new Error('headed e2e needs passwordless sudo for the kernel lock root');
    locks = ProvisionedLockRoot.create();
    process.env['DREIDAS_LOCK_ROOT'] = locks.path;
    runtimeDir = mkdtempSync(path.join(tmpdir(), 'f14-run-'));
    stack = await Stack.start('headed-two-accounts');
    second = await addSecondAccount(stack, SELLER_B);
  }, 240_000);

  afterAll(async () => {
    await stack?.close();
    locks?.remove();
    delete process.env['DREIDAS_LOCK_ROOT'];
    if (runtimeDir) rmSync(runtimeDir, { recursive: true, force: true });
    // Evidence only when the cases really ran; on W (NOT RUN) this body is never registered and nothing is written.
    if (Object.keys(results).length === 0) return;
    const day = new Date().toISOString().slice(0, 10);
    const dir = path.resolve('00_COMMAND_CENTER', 'evidence', `${day}-cycle2-headed`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'e2e-two-accounts.log'),
      `${JSON.stringify({ test: 'F14', ts: new Date().toISOString(), host_platform: process.platform, ...results }, null, 2)}\n`,
    );
  });

  it('has distinct displays and cookies; the cookie of A is AUTH_REJECTED by B; the session survives a close', async () => {
    const profiles = path.join(stack.dataDir, 'profiles');
    const dir = path.join(runtimeDir, 'inproc');
    mkdirSync(dir, { mode: 0o700 });
    const provider = new RecordingProvider({ runtimeDir: dir });
    await provider.reconcileOrphans();
    const sup = new BrowserSupervisor(profiles, {
      headless: false,
      mode: 'headed',
      display: provider,
      guard: new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 50, reconcileTimeoutMs: 5_000 }),
      monitorMs: 100,
      logger: createLogger({}, (l) => process.stderr.write(l)),
      closeTimeoutMs: 15_000,
      killAfterMs: 3_000,
    });
    try {
      const ids = [stack.accountId, second.accountId];
      for (const id of ids) {
        const page = await sup.page(id);
        await page.goto(`${stack.tmProxy.url}/listings/mine`);
        expect(new URL(page.url()).pathname, 'the enrolled session must be signed in').toBe('/listings/mine');
      }
      const act = provider.active();
      expect(act, 'two display leases must exist').toHaveLength(2);
      expect(new Set(act.map((a) => a.display)).size, 'distinct displays').toBe(2);
      expect(new Set(act.map((a) => a.serverPid)).size, 'distinct Xvfb pids').toBe(2);
      expect(ownerRecords(dir)).toHaveLength(2);
      const identity: Record<string, unknown>[] = [];
      for (const id of ids) {
        const lease = act.find((a) => a.accountId === id)!;
        expect(isAlive(lease.serverPid)).toBe(true);
        const { display: x11 } = await assertHeadedBrowser(path.join(profiles, id), lease);
        // Counts and enums only: no paths, argv or environ contents (same rule as the R1 EVIDENCE lines).
        process.stdout.write(
          `R3 EVIDENCE: x11_mine=${x11.x11_mine} server_owned=${String(x11.server_owned)} x11_other=${x11.x11_other} environ=${x11.environ}\n`,
        );
        identity.push({ ...x11 });
      }
      results['display_identity'] = identity;
      const la = provider.seen.find((l) => l.accountId === stack.accountId)!;
      const lb = provider.seen.find((l) => l.accountId === second.accountId)!;
      expect(la && lb, 'both real leases were captured').toBeTruthy();
      expect(await crossAuthCheck(la, lb), "A's cookie against B's server").toBe('AUTH_REJECTED');
      expect(await crossAuthCheck(lb, la), "B's cookie against A's server").toBe('AUTH_REJECTED');
      // Positive controls: the check can say ACCEPTED, so a rejection is meaningful; this also proves distinct cookies.
      expect(await crossAuthCheck(la, la)).toBe('ACCEPTED');
      expect(await crossAuthCheck(lb, lb)).toBe('ACCEPTED');
      results['cross_auth'] = { a_vs_b: 'AUTH_REJECTED', b_vs_a: 'AUTH_REJECTED', a_vs_a: 'ACCEPTED', b_vs_b: 'ACCEPTED' };

      await sup.close(stack.accountId);
      const again = await sup.page(stack.accountId);
      await again.goto(`${stack.tmProxy.url}/listings/mine`);
      expect(new URL(again.url()).pathname, 'session lost across a browser close').toBe('/listings/mine');
      results['inproc'] = { displays: 2, session_survives_close: true };
    } finally {
      await sup.closeAll();
    }
  }, 180_000);

  it('the headed worker serves both accounts on distinct displays and survives a restart while TestMarket stays up', async () => {
    const x11 = path.join(runtimeDir, 'worker');
    mkdirSync(x11, { mode: 0o700 });
    const profiles = path.join(stack.dataDir, 'profiles');
    const ids = [stack.accountId, second.accountId];
    const syncBoth = async () => {
      for (const id of ids) {
        const j = await stack.admin('POST', `/v1/admin/accounts/${id}/sync-inbox`);
        await stack.waitForJob(j.job.job_id, ['VERIFIED'], 90_000);
      }
    };
    const child = startHeadedWorker(stack, x11);
    expect(child.pid, 'worker pid').toBeTruthy();
    await syncBoth();
    const owners = ownerRecords(x11);
    expect(owners, 'two Xvfb owner records written by the worker').toHaveLength(2);
    expect(new Set(owners.map((o) => o.display)).size, 'distinct displays').toBe(2);
    for (const o of owners) expect(isAlive(o.pid), 'Xvfb pid alive').toBe(true);
    // owner.json records the Xvfb pid and its display: the same pair a lease carries, so the socket proof applies.
    const displays: string[] = [];
    for (const id of ids) {
      const misses: string[] = [];
      let found: string | undefined;
      for (const o of owners) {
        try {
          await assertHeadedBrowser(path.join(profiles, id), { display: o.display, serverPid: o.pid });
          found = o.display;
          break;
        } catch (e) {
          misses.push(`${o.display}: ${String((e as Error).message).split('\n')[0]}`);
        }
      }
      expect(found, `no headed browser on a leased display for account ${id} (${misses.join('; ')})`).toBeDefined();
      displays.push(found!);
    }
    expect(new Set(displays).size, 'each account on its own display').toBe(2);

    await stack.stopWorker(); // closes both browsers
    for (const o of owners) {
      const t0 = Date.now();
      while (isAlive(o.pid) && Date.now() - t0 < 15_000) await sleep(100);
      expect(isAlive(o.pid), 'Xvfb outlived a clean worker stop').toBe(false);
    }
    startHeadedWorker(stack, x11);
    await syncBoth(); // VERIFIED again: both signed-in sessions survived the restart (TestMarket never stopped)
    expect(ownerRecords(x11)).toHaveLength(2);
    results['worker'] = { accounts: 2, distinct_displays: 2, session_survives_restart: true };
  }, 400_000);
});
