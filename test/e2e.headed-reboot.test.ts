import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateLockRoot } from '../src/infrastructure/runtime/profile_lock.js';
import { accountKey, XvfbDisplayProvider } from '../src/infrastructure/runtime/xvfb_provider.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { KernelProfileGuard } from '../src/worker/profile_guard.js';
import { headedDescribe } from './helpers/headed.js';
import { assertHeadedBrowser } from './helpers/headed-worker.js';
import { ProvisionedLockRoot, requirePrivilegedOrSkip } from './helpers/lock-root.js';
import { isAlive } from './helpers/proc-tree.js';

/**
 * V only: a real host reboot between two vitest runs (phase before / phase after). Everything here is a controlled test
 * with temporary profiles; no cookie is ever read, and no server-side session survival is claimed (Q11: NOT RUN).
 * Extension ID: this branch has no extension verifier (M6), so the ID is recorded as null and its comparison is NOT RUN.
 */
const PHASE = process.env['DREIDAS_CYCLE2_REBOOT_PHASE'];
const STATE = '/var/tmp/dreidas-cycle2-reboot';
const IDS = ['reboot-a', 'reboot-b'];
const AFTER_CMD =
  'cd ~/dreidas && DREIDAS_CYCLE2_REBOOT_PHASE=after CI=true DREIDAS_REQUIRE_PRIVILEGED_TESTS=1 META_LISTER_HEADED_TESTS=1 npx vitest run test/e2e.headed-reboot.test.ts';

interface Owner {
  key: string;
  record: { pid: number; start_time: string; uid: number; cgroup: string; xvfb_path: string; display: string };
}
interface Phase1 {
  boot_id: string;
  profiles: string[];
  owners: Owner[];
  extension_id: string | null;
  local_state_present: boolean[];
}

const bootId = () => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const profileDir = (id: string) => path.join(STATE, 'profiles', id);
const evidenceDir = () => path.resolve('00_COMMAND_CENTER', 'evidence', `${new Date().toISOString().slice(0, 10)}-cycle2-headed`);

function readOwners(runtimeDir: string): Owner[] {
  const root = path.join(runtimeDir, 'x11');
  if (!existsSync(root)) return [];
  const out: Owner[] = [];
  for (const key of readdirSync(root)) {
    try {
      out.push({ key, record: JSON.parse(readFileSync(path.join(root, key, 'owner.json'), 'utf8')) });
    } catch {
      /* no readable record */
    }
  }
  return out;
}

function makeSupervisor(lockRoot: string, provider: XvfbDisplayProvider): BrowserSupervisor {
  return new BrowserSupervisor(path.join(STATE, 'profiles'), {
    headless: false,
    mode: 'headed',
    display: provider,
    guard: new KernelProfileGuard({ lockRoot: validateLockRoot(lockRoot), pollMs: 50, reconcileTimeoutMs: 5_000 }),
    monitorMs: 100,
    closeTimeoutMs: 15_000,
    killAfterMs: 3_000,
  });
}

if (PHASE !== 'before' && PHASE !== 'after') {
  describe('V reboot persistence (NOT RUN: DREIDAS_CYCLE2_REBOOT_PHASE is not before or after)', () => {
    for (const name of [
      'phase before: two headed profiles are launched and recorded',
      'phase after: same profiles relaunch headed, reconciliation CLEAR, old owner.json NOT_RUNNING, new displays',
      'server-side session survival after reboot (Q11)',
    ]) {
      it(name, (ctx) => {
        console.log(`NOT RUN: ${name}`);
        ctx.skip();
      });
    }
  });
} else {
  headedDescribe(`V reboot persistence, phase ${PHASE} (real Xvfb + pinned Chromium; reboot done by hand on V)`, () => {
    if (PHASE === 'before') {
      it('launches two headed profiles and records them for the after phase', async () => {
        if (!requirePrivilegedOrSkip()) throw new Error('reboot test needs passwordless sudo for the kernel lock root');
        rmSync(STATE, { recursive: true, force: true });
        mkdirSync(STATE, { recursive: true, mode: 0o700 });
        chmodSync(STATE, 0o700);
        const runtimeDir = path.join(STATE, 'run');
        mkdirSync(runtimeDir, { mode: 0o700 });
        mkdirSync(path.join(STATE, 'profiles'), { mode: 0o700 });
        const locks = ProvisionedLockRoot.create();
        const provider = new XvfbDisplayProvider({ runtimeDir });
        await provider.reconcileOrphans();
        const sup = makeSupervisor(locks.path, provider);
        for (const id of IDS) {
          mkdirSync(profileDir(id), { mode: 0o700 });
          locks.provision(profileDir(id));
        }
        // Deliberately never closed: the reboot is the teardown, so owner.json must stay behind as a stale record.
        for (const id of IDS) {
          const page = await sup.page(id);
          await page.goto('about:blank');
        }
        const act = provider.active();
        expect(act, 'two display leases').toHaveLength(2);
        for (const id of IDS) {
          const lease = act.find((a) => a.accountId === id);
          expect(lease, `lease for ${id}`).toBeDefined();
          expect(isAlive(lease!.serverPid)).toBe(true);
          await assertHeadedBrowser(profileDir(id), lease!);
        }
        const owners = readOwners(runtimeDir);
        expect(owners, 'two owner.json records').toHaveLength(2);
        const state: Phase1 = {
          boot_id: bootId(),
          profiles: IDS.map(profileDir),
          owners,
          extension_id: null,
          local_state_present: IDS.map((id) => existsSync(path.join(profileDir(id), 'Local State'))),
        };
        writeFileSync(path.join(STATE, 'phase1.json'), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
        console.log('RUN ON V: sudo systemctl reboot');
        console.log(`RUN ON V (after the reboot): ${AFTER_CMD}`);
      }, 180_000);
    } else {
      it('after the reboot: same profiles relaunch headed, reconciliation is CLEAR, old owners are NOT_RUNNING, new displays', async () => {
        if (!requirePrivilegedOrSkip()) throw new Error('reboot test needs passwordless sudo for the kernel lock root');
        const before = JSON.parse(readFileSync(path.join(STATE, 'phase1.json'), 'utf8')) as Phase1;
        expect(bootId(), 'the host did not reboot between the phases').not.toBe(before.boot_id);
        const runtimeDir = path.join(STATE, 'run');
        for (const p of before.profiles) expect(existsSync(p), `profile ${path.basename(p)} was reset`).toBe(true);
        before.profiles.forEach((p, i) => {
          if (before.local_state_present[i]) expect(existsSync(path.join(p, 'Local State')), 'Local State lost').toBe(true);
        });

        const locks = ProvisionedLockRoot.create();
        let sup: BrowserSupervisor | undefined;
        try {
          locks.provision(...before.profiles);
          // The guard claim succeeds and reconciliation is CLEAR for every profile (no process holds it).
          const guard = new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 50, reconcileTimeoutMs: 5_000 });
          for (const p of before.profiles) {
            const lease = await guard.claim(p);
            expect(await lease.waitUntilProfileFree({ timeoutMs: 5_000 }), `reconciliation not CLEAR for ${path.basename(p)}`).toBe(true);
            await lease.release();
          }

          // The pre-reboot owner.json records are reported NOT_RUNNING and nothing is killed.
          const provider = new XvfbDisplayProvider({ runtimeDir });
          const report = await provider.reconcileOrphans();
          expect(report.killed, 'nothing may be killed after a reboot').toEqual([]);
          for (const o of before.owners) {
            expect(report.leftAlone.find((l) => l.pid === o.record.pid), `pid ${o.record.pid}`).toEqual({ pid: o.record.pid, reason: 'NOT_RUNNING' });
          }

          sup = makeSupervisor(locks.path, provider);
          for (const id of IDS) {
            const page = await sup.page(id);
            await page.goto('about:blank');
          }
          const act = provider.active();
          expect(act, 'two display leases after the reboot').toHaveLength(2);
          expect(new Set(act.map((a) => a.display)).size, 'distinct displays').toBe(2);
          const fresh: { account: string; old_display: string; new_display: string; new_xvfb_pid: number }[] = [];
          for (const id of IDS) {
            const lease = act.find((a) => a.accountId === id);
            expect(lease, `lease for ${id}`).toBeDefined();
            expect(isAlive(lease!.serverPid), 'new Xvfb alive').toBe(true);
            await assertHeadedBrowser(profileDir(id), lease!);
            const old = before.owners.find((o) => o.key === accountKey(id));
            expect(lease!.serverPid, 'a new Xvfb server, not the pre-reboot one').not.toBe(old?.record.pid);
            fresh.push({ account: id, old_display: old?.record.display ?? 'unknown', new_display: lease!.display, new_xvfb_pid: lease!.serverPid });
          }
          // Extension ID comparison: NOT RUN (no extension verifier in this branch; recorded as null in both phases).
          console.log('NOT RUN: extension ID comparison (extension verifier is M6)');
          console.log('NOT RUN: server-side session survival after reboot (Q11)');
          const dir = evidenceDir();
          mkdirSync(dir, { recursive: true });
          writeFileSync(
            path.join(dir, 'reboot.json'),
            `${JSON.stringify(
              {
                test: 'reboot',
                ts: new Date().toISOString(),
                boot_id_changed: true,
                guard_claim: 'OK',
                reconciliation: 'CLEAR',
                old_owner_records: before.owners.map((o) => ({ pid: o.record.pid, report: 'NOT_RUNNING' })),
                killed: report.killed,
                accounts: fresh,
                extension_id: { before: before.extension_id, after: null, compared: 'NOT RUN' },
                server_side_session_survival: 'NOT RUN (Q11)',
              },
              null,
              2,
            )}\n`,
          );
        } finally {
          await sup?.closeAll();
          locks.remove();
          rmSync(STATE, { recursive: true, force: true });
        }
      }, 180_000);
    }
  });
}
